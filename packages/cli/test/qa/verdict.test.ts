import { expect, test } from "bun:test";
import { discountContaminated } from "../../src/qa/verdict.js";

const check = (step: string | null, verdict: "pass" | "fail") => ({
  step,
  type: "equals" as const,
  verdict,
  expected: true,
  actual: false,
});

test("a contaminated run cannot fail a step, only be inconclusive", () => {
  const report = { verdict: "fail" as const, checks: [check("use", "fail")] };
  expect(discountContaminated(report)).toMatchObject({
    verdict: "inconclusive",
    checks: [{ verdict: "inconclusive" }],
  });
});

test("a failed workspace check still fails a contaminated run", () => {
  const report = { verdict: "fail" as const, checks: [check(null, "fail")] };
  expect(discountContaminated(report).verdict).toBe("fail");
});
