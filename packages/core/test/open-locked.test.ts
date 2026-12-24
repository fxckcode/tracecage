import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openTraceStore } from "../src/index.js";

test("opening waits for another process that holds the database", async () => {
  const home = mkdtempSync(join(tmpdir(), "tracecage-locked-"));
  const path = join(home, "tracecage.db");
  new Database(path).close();
  const holder = Bun.spawn(
    [
      process.execPath,
      "-e",
      `const { Database } = require("bun:sqlite");
       const db = new Database(${JSON.stringify(path)});
       db.run("BEGIN EXCLUSIVE");
       console.log("locked");
       Bun.sleepSync(700);
       db.run("COMMIT");`,
    ],
    { stdout: "pipe" },
  );
  try {
    await holder.stdout.getReader().read();
    openTraceStore({ home }).close();
    expect(await holder.exited).toBe(0);
  } finally {
    holder.kill();
    rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  }
}, 30_000);
