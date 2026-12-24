#!/usr/bin/env bash
set -euo pipefail

# Replaces the required-check list; inspect existing protection before applying.
repo=fxckcode/tracecage
endpoint="repos/$repo/branches/main/protection/required_status_checks"
payload='{"strict":true,"checks":[{"context":"check","app_id":15368}]}'

if [[ $# -gt 1 || ( $# -eq 1 && $1 != --apply ) ]]; then
  echo 'Usage: configure-required-checks.sh [--apply]' >&2
  exit 2
fi

printf 'gh api --method PUT %q --input - <<'"'"'JSON'"'"'\n%s\nJSON\n' "$endpoint" "$payload"
if [[ ${1:-} != --apply ]]; then
  echo 'Dry run only. Review current protection and checks before using --apply.'
  exit 0
fi

# Fail rather than creating or replacing other branch protection settings.
gh api "repos/$repo/branches/main/protection" --silent
printf '%s\n' "$payload" | gh api --method PUT "$endpoint" --input -
