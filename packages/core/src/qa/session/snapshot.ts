import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { join, relative, sep } from "node:path";

export interface SnapshotFile {
  /** Relative to the project root, with forward slashes. */
  path: string;
  /** Base64 content. */
  data: string;
}

export interface Snapshot {
  id: string;
  files: SnapshotFile[];
}

const MAX_FILES = 10_000;
const MAX_FILE_BYTES = 5 * 1024 * 1024;
const MAX_TOTAL_BYTES = 50 * 1024 * 1024;

/** Names that never enter a snapshot: VCS metadata, credentials and agent logins. */
const EXCLUDED = [
  /^\.(git|hg|svn)$/,
  /^\.env(rc)?($|\.)/,
  /^\.(ssh|aws|azure|gnupg|docker|kube|claude|codex|gemini|tracecage|credentials)$/,
  /^\.(npmrc|netrc|pypirc|git-credentials)$/,
  /^(secrets|credentials(\.json)?|auth\.json)$/,
  /^id_(rsa|dsa|ecdsa|ed25519)/,
  /\.(pem|key|p12|pfx|keystore)$/,
];

const excluded = (name: string) => EXCLUDED.some((pattern) => pattern.test(name.toLowerCase()));

function segments(entry: string): string[] {
  const parts = entry
    .replaceAll("\\", "/")
    .split("/")
    .filter((part) => part !== "" && part !== ".");
  if (/^[\\/]/.test(entry) || entry.includes(":") || parts.includes("..") || !parts.length) {
    throw new Error(`include "${entry}" must be a relative path inside the project root`);
  }
  if (parts.some(excluded)) {
    throw new Error(`include "${entry}" names a credential or VCS path, which is never copied`);
  }
  return parts;
}

/** Stats without following links, so a link is seen as a link. */
function inspect(full: string, path: string) {
  const stat = lstatSync(full, { throwIfNoEntry: false });
  if (!stat) throw new Error(`include "${path}" does not exist`);
  if (stat.isSymbolicLink()) throw new Error(`"${path}" is a link; links are not copied`);
  if (!stat.isFile() && !stat.isDirectory()) throw new Error(`"${path}" is a special file`);
  if (stat.isFile() && stat.nlink > 1) {
    throw new Error(`"${path}" is a hard link; links are not copied`);
  }
  return stat;
}

/** Reads the approved inputs under `root` once. Everything is validated before it is used. */
export function takeSnapshot(root: string, include: string[]): Snapshot {
  // The native call also expands Windows 8.3 aliases, so it is used for both sides.
  const base = realpathSync.native(root);
  const files = new Map<string, Buffer>();
  let total = 0;

  const add = (requested: string) => {
    const full = join(base, requested);
    const stat = inspect(full, requested);
    // Exclusions apply to what the name opens: `ENV~1` is `.env`.
    const real = relative(base, realpathSync.native(full)).split(sep);
    const path = real.join("/");
    if (real.includes("..") || real.some(excluded)) {
      throw new Error(
        `include "${requested}" names a credential or VCS path, which is never copied`,
      );
    }
    if (stat.isDirectory()) {
      for (const name of readdirSync(full)) {
        // npm fills `.bin` with links; a server is started by its file path instead.
        const links = name === ".bin" && /(^|\/)node_modules$/.test(path);
        if (!links && !excluded(name)) add(`${path}/${name}`);
      }
      return;
    }
    if (files.has(path)) return;
    if (stat.size > MAX_FILE_BYTES) throw new Error(`"${path}" is too large for a snapshot`);
    const content = readFileSync(full);
    total += content.length;
    if (files.size >= MAX_FILES || total > MAX_TOTAL_BYTES) {
      throw new Error(`the snapshot is too large (limit ${MAX_FILES} files, 50 MiB)`);
    }
    files.set(path, content);
  };

  for (const entry of include) {
    const parts = segments(entry);
    // Every parent must be a real directory, or the entry could lead outside the root.
    for (let i = 1; i < parts.length; i++) {
      const parent = parts.slice(0, i).join("/");
      inspect(join(base, parent), parent);
    }
    add(parts.join("/"));
  }

  const hash = createHash("sha256");
  const sorted = [...files].sort(([a], [b]) => (a < b ? -1 : 1));
  for (const [path, content] of sorted) hash.update(`${path}\0${content.length}\0`).update(content);
  return {
    id: `sha256:${hash.digest("hex")}`,
    files: sorted.map(([path, content]) => ({ path, data: content.toString("base64") })),
  };
}
