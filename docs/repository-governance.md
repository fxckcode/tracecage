# Repository governance

This checklist tracks [issue #15](https://github.com/fxckcode/tracecage/issues/15). GitHub settings are external to the repository; merging this document does not apply them.

## Repository profile

- Description: Local Docker QA lab for testing MCPs, skills, and plugins across CLI agents with live observability
- Topics: `mcp`, `model-context-protocol`, `docker`, `sandbox`, `ai-agents`, `claude-code`, `codex`, `opencode`, `observability`, `qa`, `bun`, `typescript`.
- Homepage is blank until a project site exists.

## Merge policy and main protection

- Classic branch protection on `main` requires a pull request, including for administrators, with zero required approvals. Force pushes and deletion are disabled.
- Squash merging and automatic deletion of merged head branches are enabled. Merge commits and rebase merging remain available; maintainers should choose squash when merging. Automatic deletion affects shared remote branches, so coordinate branch ownership.
- **Pending:** Require the actual CI check after the CI workflow lands on `main` and a pull-request run confirms its check name. CI currently exists only on feature branches; requiring an unavailable check would block merges. Inspect the resulting protection settings and test a disposable pull request without changing `main` directly.
- GitHub's default merge selection is not established by these settings; do not assume that enabling squash makes it the default. Retaining the other merge methods avoids disrupting ongoing work.

Administrators can update protection if a check is renamed or the team needs to recover from a blocked merge. Coordinate changes with maintainers.

## Optional security and community settings

Dependabot vulnerability alerts are enabled. Discussions and Dependabot security updates remain optional and were not enabled. Security advisories can be managed through the repository's Security tab.
