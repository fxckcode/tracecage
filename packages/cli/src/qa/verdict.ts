import type { QaCheckResult, QaVerdict } from "@tracecage/core";

/**
 * The marker reached the model before the artifact was used, so step observations prove
 * nothing either way. Workspace checks (no step) are still real evidence.
 */
export function discountContaminated<T extends { verdict: QaVerdict; checks: QaCheckResult[] }>(
  report: T,
): T {
  for (const check of report.checks) {
    if (check.step !== null && check.verdict === "fail") check.verdict = "inconclusive";
  }
  const has = (verdict: QaVerdict) => report.checks.some((c) => c.verdict === verdict);
  report.verdict = has("fail")
    ? "fail"
    : has("execution_error")
      ? "execution_error"
      : "inconclusive";
  return report;
}
