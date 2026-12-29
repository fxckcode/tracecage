/**
 * JSON lines exchanged over the container's attached stdin and stdout between the trusted
 * host session and the in-container driver. Everything the driver sends is untrusted.
 */
import type { QaProfile } from "../../config.js";
import type { RedactionOptions } from "../../redact.js";
import type { SnapshotFile } from "./snapshot.js";

export interface QaSubject {
  agent: import("../../config.js").AgentId;
  api: "anthropic" | "responses";
  skill: string;
  marker: string;
  fixture?: string;
  command: string[];
  config: import("../../adapter.js").GeneratedFile[];
}
export type DriverRequest =
  | {
      id: number;
      op: "init";
      subject?: QaSubject;
      files: SnapshotFile[];
      outsideDirs?: string[];
      prepare?: string[];
      target: QaProfile["target"];
      identities?: QaProfile["identities"];
      redaction: RedactionOptions;
      timeoutMs: number;
    }
  | { id: number; op: "workspace"; timeoutMs: number }
  | { id: number; op: "outside"; timeoutMs: number }
  | { id: number; op: "list"; as?: string; timeoutMs: number }
  | {
      id: number;
      op: "call";
      as?: string;
      validate?: boolean;
      name: string;
      args: Record<string, unknown>;
      timeoutMs: number;
    }
  | { id: number; op: "cancel"; target: number };

export type DriverMessage =
  | { id: number; ok: true; result?: unknown }
  | { id: number; ok: false; error: string; detail?: string; kind?: "json_rpc" | "invalid_args" }
  /** A recorded MCP exchange. */
  | { event: unknown }
  /** The target went away; no further operation can succeed. */
  | { closed: string };
