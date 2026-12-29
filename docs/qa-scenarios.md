# QA scenarios

A QA scenario is declarative JSON that states what to call on a target MCP server and what you
expect. It contains no code. `evaluateQaScenario` (from `@tracecage/core`) validates it, runs it
through a `QaDriver` and returns one JSON report, the same for MCP and JSON callers.

## Example

A read-only validator that must accept a string and reject anything else:

```json
{
  "version": 1,
  "name": "validator",
  "objective": "accepts strings, rejects anything else",
  "steps": [
    {
      "id": "valid",
      "tool": "validate",
      "args": { "input": "abc" },
      "expect": [{ "type": "success" }, { "type": "equals", "path": "valid", "value": true }]
    },
    {
      "id": "malformed",
      "tool": "validate",
      "args": { "input": 7 },
      "expect": [{ "type": "error", "contains": "must be a string" }]
    }
  ]
}
```

## Fields

| Field | Meaning |
| --- | --- |
| `version` | `1` |
| `name`, `objective` | What is being tested |
| `target`, `fixture` | Optional labels for the runtime; the evaluator does not read them |
| `steps` | Up to 50 calls: `id`, `tool`, `args`, `timeoutMs` (default 30000), `expect` |
| `checks` | Checks on what happened as a whole |
| `benchmark` | Optional timing of one step |

`qa-json` exits 0 only when the verdict is `pass`. The verdict and every check are stored in the
trace under the scenario name, and a run that did not pass never reads as a success.

A scenario needs at least one step or check. Unknown fields and check types are rejected.
Before any call, every step tool must be listed by the target and, when the caller passes
`allowedTools`, be in that list. The evaluator does not validate arguments itself. A step that
expects an `error` asks the driver not to, so that malformed input can reach the target. The
[CLI controller](qa-controllers.md) validates the arguments of every other step.

Step checks (`expect`):

| Check | Passes when |
| --- | --- |
| `{ "type": "success" }` | The tool did not report `isError` |
| `{ "type": "error", "contains"? }` | The tool reported `isError`, with that text if given |
| `{ "type": "equals", "path"?, "value" }` | The output, or the value at the dot path, equals `value` |
| `{ "type": "contains", "path"?, "value" }` | The output text, or the value at the dot path, contains `value` |
| `{ "type": "not_equals", "path"?, "value" }` | The output, or the value at the dot path, is not `value` |
| `{ "type": "not_contains", "path"?, "value" }` | `value` is nowhere in the response (text, structured content and keys), or at the dot path |
| `{ "type": "count", "path"?, "equals"?, "min"?, "max"? }` | The list has that many items; at least one limit is required |
| `{ "type": "max_bytes", "path"?, "limit" }` | The UTF-8 byte size of the response (`content` and `structuredContent`), or the value at the dot path, is at most `limit` |
| `{ "type": "stable_schema", "path"?, "repeats"? }` | Repeating the identical call `repeats` times (default `1`, max `10`) keeps the same structural JSON shape (keys, types, and `isError` / `structuredContent` presence) |
| `{ "type": "no_env_leak", "vars"? }` | The response (including error payloads) does not contain configured env var values, `redaction.secrets`, or built-in credential patterns; `vars` checks those specific variable names |

A negative check on a path that does not exist is `inconclusive`, never a pass.

`max_bytes` is checked before the 256 KiB output guard, so an oversized response or value `fail`s
instead of turning `inconclusive`; `limit` is at most 1 MiB, because a larger response ends the
session. `stable_schema` repeat calls count toward the profile's `max_calls` limit but not toward
`tool_calls`, and an empty list matches a list of any item shape. `no_env_leak` inspects the
unredacted responses, repeats and protocol errors included, and reports only leaked variable names
or generic labels (`"secret"`, `"credential_pattern"`), never the raw values. A value named in
`vars` is searched however short it is, so naming one such as `true` can fail by coincidence.
Encoded copies (base64 and the like) are not detected.
`outside_writes` applies to direct sessions; for a skill or plugin subject it is `inconclusive`.

The output is `structuredContent`, or else the text content parsed as JSON when possible.

Scenario checks (`checks`):

| Check | Passes when |
| --- | --- |
| `{ "type": "tool_calls", "tool", "min"?, "max"? }` | The call count is in range. `min` defaults to 1, or 0 when `max` is 0 |
| `{ "type": "workspace", "added"?, "modified"?, "deleted"? }` | Exactly those paths changed. An omitted list means none |
| `{ "type": "outside_writes", "allowed"? }` | Nothing unexpected changed outside the disposable workspace (QA sessions monitor `/tmp`, `/home/node`, `/dev/shm` and `/dev/mqueue`, comparing the start and end state). `allowed` permits exact paths or `dir/` prefixes |
| `{ "type": "tools", "present"?, "absent"?, "only"? }` | `tools/list` has all of `present`, none of `absent`, and exactly `only` |

Workspace checks use the `WorkspaceDiff` that the caller returns from `collectEvidence`, which
runs once after the steps. The same callback can return `outsideWrites` and `toolCalls` observed
elsewhere, for example from an agent run; without `toolCalls`, the calls made by the steps are
counted.

## Passing data between steps

An argument written as `{ "$from": "<step id>.<dot path>" }`, at any depth, is replaced by what
that earlier step returned:

```json
{ "id": "approve", "tool": "approve", "args": { "id": { "$from": "propose.changeId" } },
  "expect": [{ "type": "success" }] }
```

If the value is not there, the step is not run and its checks are `inconclusive`.

## Report

```json
{
  "version": 1,
  "scenario": "validator",
  "traceId": "...",
  "verdict": "pass",
  "checks": [
    { "step": "valid", "type": "success", "verdict": "pass", "expected": "success", "actual": "success" }
  ]
}
```

| Verdict | Meaning |
| --- | --- |
| `pass` | Every check was observed and met, including an expected rejection |
| `fail` | At least one check was observed and not met |
| `execution_error` | The run broke: invalid scenario, unsupported tool, protocol error, timeout, cancellation |
| `inconclusive` | Evidence is missing, so nothing can be claimed |

The report takes the first verdict that applies, in the order of that table. After an execution
error, the remaining steps do not run.

`expected` and `actual` are redacted and truncated. Pass `redaction` to add keys, patterns or
literal secrets. Key-based redaction applies to the whole value path and to text that is JSON.
Target output over 256 KiB or nested deeper than 64 levels is not judged by value, and a scenario
nested deeper than that is rejected.

A JSON-RPC invalid-params error (-32602) sent by the target can satisfy an expected error, like
a tool result with `isError`. The same code raised by the client, for example for a result that
breaks the tool's output schema, cannot. Timeouts, local schema failures and transport failures
are execution errors.

## Benchmarks

Metrics are collected only when the scenario asks for them:

```json
{
  "benchmark": {
    "step": "valid",
    "samples": 100,
    "warmup": 5,
    "concurrency": 4,
    "budgets": { "p95Ms": 50, "errorRate": 0 }
  }
}
```

`samples` is 1 to 1000, `warmup` 0 to 100 and `concurrency` 1 to 16. The step is sampled after
all checks, and only if it passed them. Sampling repeats the call, so do not benchmark a step
whose repetition is unsafe. A sample is an error when the call fails or the response does not
meet the step's checks.

The report gets a `metrics` object with `samples`, `warmup`, `concurrency`, `errors`,
`errorRate`, `p50Ms`, `p95Ms`, `p99Ms`, `throughputPerSecond` and `budgets`:

- Latency is the driver's per-call time, so it leaves out container startup and model reasoning.
- Percentiles use the nearest rank over successful samples. A percentile is `null` with too few
  of them: 2 for p50, 20 for p95, 100 for p99.
- Budgets are `p50Ms`, `p95Ms`, `p99Ms`, `errorRate` (maximums) and `minThroughputPerSecond`.
  A budget on a `null` value is `inconclusive`.

`metrics.verdict` covers the budgets only and is `null` without them. A missed budget does not
change the functional `verdict`; read both.
