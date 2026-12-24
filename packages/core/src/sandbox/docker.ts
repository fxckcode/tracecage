export interface DockerResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface DockerOptions {
  /** Attach the caller's terminal (interactive auth flows). */
  inherit?: boolean;
  /** Receives output as it arrives, in addition to the captured result. */
  onOutput?: (stream: "stdout" | "stderr", chunk: string) => void;
}

/** Runs one Docker CLI command. Injectable so orchestration can be tested without a daemon. */
export type Docker = (args: string[], options?: DockerOptions) => Promise<DockerResult>;

async function drain(
  source: ReadableStream<Uint8Array>,
  stream: "stdout" | "stderr",
  onOutput: DockerOptions["onOutput"],
): Promise<string> {
  const decoder = new TextDecoder();
  let text = "";
  for await (const bytes of source as unknown as AsyncIterable<Uint8Array>) {
    const chunk = decoder.decode(bytes, { stream: true });
    text += chunk;
    onOutput?.(stream, chunk);
  }
  return text;
}

export const dockerCli: Docker = async (args, options = {}) => {
  if (options.inherit) {
    const child = Bun.spawn(["docker", ...args], {
      stdin: "inherit",
      stdout: "inherit",
      stderr: "inherit",
    });
    return { exitCode: await child.exited, stdout: "", stderr: "" };
  }
  const child = Bun.spawn(["docker", ...args], { stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exitCode] = await Promise.all([
    drain(child.stdout, "stdout", options.onOutput),
    drain(child.stderr, "stderr", options.onOutput),
    child.exited,
  ]);
  return { exitCode, stdout, stderr };
};

/** Runs a Docker command that must succeed. */
export async function dockerOk(docker: Docker, args: string[]): Promise<DockerResult> {
  const result = await docker(args);
  if (result.exitCode !== 0) {
    throw new Error(`docker ${args[0]} failed (${result.exitCode}): ${result.stderr.trim()}`);
  }
  return result;
}
