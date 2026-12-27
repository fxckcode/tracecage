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

A scenario needs at least one step or check. Unknown fields and check types are rejected.
Before any call, every step tool must be listed by the target and, when the caller passes
`allowedTools`, be in that list. Arguments are not validated against the tool schema, so that
malformed input can be tested.

Step checks (`expect`):

| Check | Passes when |
| --- | --- |
| `{ "type": "success" }` | The tool did not report `isError` |
| `{ "type": "error", "contains"? }` | The tool reported `isError`, with that text if given |
| `{ "type": "equals", "path"?, "value" }` | The output, or the value at the dot path, equals `value` |
| `{ "type": "contains", "path"?, "value" }` | The output text, or the value at the dot path, contains `value` |

The output is `structuredContent`, or else the text content parsed as JSON when possible.

Scenario checks (`checks`):

| Check | Passes when |
| --- | --- |
| `{ "type": "tool_calls", "tool", "min"?, "max"? }` | The call count is in range. `min` defaults to 1, or 0 when `max` is 0 |
| `{ "type": "workspace", "added"?, "modified"?, "deleted"? }` | Exactly those paths changed. An omitted list means none |

Workspace checks use the `WorkspaceDiff` that the caller returns from `collectEvidence`, which
runs once after the steps. The same callback can return `toolCalls` observed elsewhere, for
example from an agent run; without them, the calls made by the steps are counted.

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
literal secrets. Target output over 256 KiB is not judged by value.

A `protocolError` is always an execution error: the driver cannot tell a JSON-RPC rejection from
a timeout, so an `error` check only matches a tool result with `isError`.
