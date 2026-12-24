import { join } from "node:path";
import { type Docker, dockerOk } from "./docker.js";

const PROXY_URL = "http://tracecage-egress:3128";
const SCRIPT = "/tmp/egress-proxy.mjs";

/** Environment that makes agents and Node processes use the egress proxy. */
export const PROXY_ENV: Record<string, string> = {
  HTTP_PROXY: PROXY_URL,
  HTTPS_PROXY: PROXY_URL,
  http_proxy: PROXY_URL,
  https_proxy: PROXY_URL,
  NO_PROXY: "127.0.0.1,localhost",
  no_proxy: "127.0.0.1,localhost",
  NODE_USE_ENV_PROXY: "1",
};

export interface Egress {
  network: string;
  /** `host:port` pairs the proxy refused. */
  denied(): Promise<string[]>;
  close(): Promise<void>;
}

/**
 * Creates an internal Docker network (no route out) plus a proxy container that is on both
 * that network and the default bridge. Anything ignoring the proxy simply cannot connect.
 */
export async function startEgress(
  options: { runId: string; image: string; allow: string[] },
  docker: Docker,
): Promise<Egress> {
  const network = `tracecage-net-${options.runId}`;
  const proxy = `tracecage-egress-${options.runId}`;
  const close = async () => {
    await docker(["rm", "-f", proxy]);
    await docker(["network", "rm", network]);
  };
  // The proxy is what connects to allowed hosts, and only Docker Desktop resolves this by itself.
  const hostAlias = options.allow.some((entry) => entry.split(":")[0] === "host.docker.internal")
    ? ["--add-host", "host.docker.internal:host-gateway"]
    : [];
  try {
    await dockerOk(docker, ["network", "create", "--internal", network]);
    await dockerOk(docker, [
      "create",
      "--name",
      proxy,
      "--cap-drop",
      "ALL",
      "--security-opt",
      "no-new-privileges",
      ...hostAlias,
      options.image,
      "node",
      SCRIPT,
      JSON.stringify(options.allow),
    ]);
    await dockerOk(docker, ["cp", join(import.meta.dir, "egress-proxy.mjs"), `${proxy}:${SCRIPT}`]);
    await dockerOk(docker, ["network", "connect", "--alias", "tracecage-egress", network, proxy]);
    await dockerOk(docker, ["start", proxy]);
    for (let attempt = 0; ; attempt++) {
      if ((await docker(["logs", proxy])).stdout.includes("ready")) break;
      if (attempt >= 50) throw new Error("egress proxy did not become ready");
      await Bun.sleep(100);
    }
  } catch (error) {
    await close();
    throw error;
  }
  return {
    network,
    async denied() {
      const logs = (await docker(["logs", proxy])).stdout;
      return [...new Set([...logs.matchAll(/^denied (.+)$/gm)].map((m) => m[1] ?? ""))];
    },
    close,
  };
}
