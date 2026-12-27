/** A container started with its stdio attached: the private channel to the sandbox. */
export interface Attached {
  write(data: string): void;
  /** Closes the container's stdin. */
  end(): void;
  stdout: AsyncIterable<Uint8Array>;
  stderr: AsyncIterable<Uint8Array>;
  exited: Promise<number>;
  /** Kills the local attach client only; the container is removed separately. */
  kill(): void;
}

export type Attach = (container: string) => Attached;

export const dockerAttach: Attach = (container) => {
  const child = Bun.spawn(["docker", "start", "-a", "-i", container], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  // A container that exits early closes the pipe; `exited` is what reports it.
  const quietly = (action: () => unknown) => {
    try {
      Promise.resolve(action()).catch(() => {});
    } catch {}
  };
  return {
    write(data) {
      quietly(() => child.stdin.write(data));
      quietly(() => child.stdin.flush());
    },
    end: () => quietly(() => child.stdin.end()),
    stdout: child.stdout as unknown as AsyncIterable<Uint8Array>,
    stderr: child.stderr as unknown as AsyncIterable<Uint8Array>,
    exited: child.exited,
    kill: () => child.kill(),
  };
};
