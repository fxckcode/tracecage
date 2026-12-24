// Allowlisting forward proxy. Runs with Node in its own container, the only route out of the
// sandbox's internal network. Usage: node egress-proxy.mjs <json array of "host[:port]">
import { createServer, request as forward } from "node:http";
import { connect } from "node:net";

const rules = JSON.parse(process.argv[2] ?? "[]").map((rule) => {
  const [host, port] = rule.toLowerCase().split(":");
  return { host, ports: port ? [Number(port)] : [80, 443] };
});

function allowed(host, port) {
  const name = host.toLowerCase();
  return rules.some(
    (rule) =>
      rule.ports.includes(port) &&
      (rule.host.startsWith("*.") ? name.endsWith(rule.host.slice(1)) : name === rule.host),
  );
}

function deny(host, port) {
  process.stdout.write(`denied ${host}:${port}\n`);
}

const proxy = createServer((req, res) => {
  let url;
  try {
    url = new URL(req.url);
  } catch {
    res.writeHead(400).end();
    return;
  }
  const port = Number(url.port || 80);
  if (url.protocol !== "http:" || !allowed(url.hostname, port)) {
    deny(url.hostname, port);
    res.writeHead(403).end("blocked by TraceCage egress policy");
    return;
  }
  const upstream = forward(url, { method: req.method, headers: req.headers }, (reply) => {
    res.writeHead(reply.statusCode ?? 502, reply.headers);
    reply.pipe(res);
  });
  upstream.on("error", () => res.writeHead(502).end());
  req.pipe(upstream);
});

proxy.on("connect", (req, socket, head) => {
  const [host, port = "443"] = req.url.split(":");
  socket.on("error", () => {});
  if (!allowed(host, Number(port))) {
    deny(host, port);
    socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
    return;
  }
  const upstream = connect(Number(port), host, () => {
    socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    upstream.write(head);
    upstream.pipe(socket);
    socket.pipe(upstream);
  });
  upstream.on("error", () => socket.destroy());
  socket.on("close", () => upstream.destroy());
});

proxy.listen(3128, () => process.stdout.write("ready\n"));
