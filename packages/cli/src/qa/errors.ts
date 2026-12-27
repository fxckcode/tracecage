/** Every code a caller can receive; each one is explained in docs/qa-controllers.md. */
export const QA_CODES = [
  "busy",
  "budget_exceeded",
  "cancelled",
  "docker_unavailable",
  "execution_error",
  "expired",
  "external_target",
  "invalid_args",
  "invalid_plan",
  "invalid_plugin",
  "invalid_request",
  "invalid_skill_or_marker",
  "invalid_subject_scenario",
  "missing_artifact",
  "missing_fixture",
  "not_callable",
  "not_ready",
  "plan_changed",
  "recursive_target",
  "restart_required",
  "scope_required",
  "start_failed",
  "stopped",
  "tool_denied",
  "unknown_session",
  "unsafe_artifact",
  "unsupported_fixture",
  "unsupported_hooks",
  "unsupported_plugin",
  "unsupported_subject",
  "unsupported_target",
] as const;
export type QaCode = (typeof QA_CODES)[number];

export class QaError extends Error {
  // biome-ignore lint/complexity/noUselessConstructor: only documented codes can be thrown.
  constructor(code: QaCode) {
    super(code);
  }
}
export function failure(error: unknown) {
  return { ok: false, code: error instanceof QaError ? error.message : "execution_error" };
}
