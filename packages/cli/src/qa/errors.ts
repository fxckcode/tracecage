export class QaError extends Error {}
export function failure(error: unknown) {
  return { ok: false, code: error instanceof QaError ? error.message : "execution_error" };
}
