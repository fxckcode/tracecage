#!/usr/bin/env bash
set -euo pipefail

# Reads existing branch protection, merges the required CI check without dropping
# existing checks, and updates required_status_checks via PATCH only with --apply.
repo="${TRACECAGE_REPO:-fxckcode/tracecage}"
branch="${TRACECAGE_BRANCH:-main}"
target_context="${TRACECAGE_CHECK_CONTEXT:-check}"
target_app_id="${TRACECAGE_CHECK_APP_ID:-15368}"

if [[ $# -gt 1 || ( $# -eq 1 && $1 != --apply ) ]]; then
  echo 'Usage: configure-required-checks.sh [--apply]' >&2
  exit 2
fi

apply=false
if [[ ${1:-} == --apply ]]; then
  apply=true
fi

if command -v bun >/dev/null 2>&1; then
  json_runtime=(bun -e)
elif command -v node >/dev/null 2>&1; then
  json_runtime=(node -e)
else
  echo 'Error: bun or node is required to parse and merge required status checks JSON.' >&2
  exit 1
fi

protection_endpoint="repos/$repo/branches/$branch/protection"
endpoint="$protection_endpoint/required_status_checks"

# Fail rather than creating or replacing other branch protection settings.
protection_json="$(gh api "$protection_endpoint")"

# Extract required_status_checks from the protection payload when present,
# otherwise query the required_status_checks endpoint directly.
current_checks_json="$(
  printf '%s' "$protection_json" | "${json_runtime[@]}" '
    const fs = require("node:fs");
    const data = JSON.parse(fs.readFileSync(0, "utf8") || "{}");
    if (
      data &&
      typeof data === "object" &&
      data.required_status_checks &&
      typeof data.required_status_checks === "object"
    ) {
      process.stdout.write(JSON.stringify(data.required_status_checks));
    }
  '
)"

if [[ -z $current_checks_json ]]; then
  checks_err_file="$(mktemp)"
  trap 'rm -f "$checks_err_file"' EXIT
  if current_checks_json="$(gh api "$endpoint" 2>"$checks_err_file")"; then
    :
  else
    checks_err="$(cat "$checks_err_file")"
    if [[ $checks_err == *"404"* || $checks_err == *"Required status checks not enabled"* ]]; then
      current_checks_json='{"strict":false,"checks":[]}'
    else
      printf '%s\n' "$checks_err" >&2
      exit 1
    fi
  fi
fi

merge_output="$(
  printf '%s' "$current_checks_json" | TARGET_CONTEXT="$target_context" TARGET_APP_ID="$target_app_id" "${json_runtime[@]}" '
    const fs = require("node:fs");
    const targetContext = process.env.TARGET_CONTEXT || "check";
    const targetAppId = Number(process.env.TARGET_APP_ID);
    if (!Number.isInteger(targetAppId)) {
      throw new Error("Invalid TRACECAGE_CHECK_APP_ID: " + process.env.TARGET_APP_ID);
    }
    const current = JSON.parse(fs.readFileSync(0, "utf8") || "{}");
    const rawChecks = Array.isArray(current.checks)
      ? current.checks
      : Array.isArray(current.contexts)
        ? current.contexts.map((context) => ({ context }))
        : [];

    const merged = [];
    const seen = new Set();
    let hasTarget = false;

    for (const item of rawChecks) {
      if (!item || typeof item.context !== "string" || item.context.length === 0) continue;
      const entry =
        typeof item.app_id === "number" && Number.isInteger(item.app_id)
          ? { context: item.context, app_id: item.app_id }
          : { context: item.context };
      const key = entry.context + "\0" + (entry.app_id ?? "");
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push(entry);
      if (entry.context === targetContext && entry.app_id === targetAppId) {
        hasTarget = true;
      }
    }

    if (!hasTarget) {
      merged.push({ context: targetContext, app_id: targetAppId });
    }

    const alreadyStrict = current.strict === true;
    const status = alreadyStrict && hasTarget ? "unchanged" : "changed";
    const payload = JSON.stringify({ strict: true, checks: merged });
    process.stdout.write(status + "\n" + payload + "\n");
  '
)"

status="${merge_output%%$'\n'*}"
status="${status%$'\r'}"
payload="${merge_output#*$'\n'}"
payload="${payload%$'\n'}"
payload="${payload%$'\r'}"

if [[ $status == unchanged ]]; then
  echo "Required status checks already include '$target_context' (app_id=$target_app_id) with strict=true. No changes needed."
  exit 0
fi

printf 'gh api --method PATCH %q --input - <<'"'"'JSON'"'"'\n%s\nJSON\n' "$endpoint" "$payload"
if [[ $apply != true ]]; then
  echo 'Dry run only. Review the merged checks above before using --apply.'
  exit 0
fi

printf '%s\n' "$payload" | gh api --method PATCH "$endpoint" --input -
