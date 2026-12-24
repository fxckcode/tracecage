# Repository governance

This is the owner checklist for [issue #15](https://github.com/fxckcode/tracecage/issues/15).
GitHub repository settings are external to this repository; merging this document
does not apply them. Review the existing settings and coordinate with maintainers
before changing merge policy or branch protection.

## Repository profile

- Description: Local Docker QA lab for testing MCPs, skills, and plugins across CLI agents with live observability
- Topics: `mcp`, `model-context-protocol`, `docker`, `sandbox`, `ai-agents`,
  `claude-code`, `codex`, `opencode`, `observability`, `qa`, `bun`, `typescript`.
- Leave the homepage blank until a project site exists.

Verify the description and topics in the repository's About settings. They can
be changed there if the project scope evolves.

## Merge policy and main protection

1. First land the CI workflow on `main` and confirm it runs successfully on a
   pull request. At the time this checklist was written, `main` contained no
   workflow; configuring an unavailable required check could block all merges.
2. In Settings > Rules > Rulesets, review existing rules before creating a
   ruleset targeting `main`. Require a pull request before merging and require
   the actual, observed CI check to pass. Confirm whether administrators or
   other actors can bypass the rules; do not add bypasses unintentionally.
   If using classic branch protection instead, verify that it applies to `main`
   and includes administrators if direct pushes by administrators must also be
   blocked.
3. In Settings > General > Pull Requests, enable squash merging and set it as
   the preferred/default merge method where GitHub supports that setting. Decide
   whether to retain other merge methods with maintainers. Enable automatic head
   branch deletion only after agreeing on the impact on shared branches.
4. Verify the applied settings in GitHub. Use a disposable branch and pull
   request to confirm the expected CI check is required, cannot be bypassed by
   an ordinary contributor, and must pass before merging. Do not test direct
   pushes by changing `main`; inspect rule evaluation or use a disposable
   repository with equivalent settings instead. Check administrator bypass
   separately. Document any intentional exceptions.

A ruleset or branch protection change can block the team's work if the check
name, integration, or bypass policy is wrong. An administrator can edit or
disable the rule to recover; coordinate before doing so. Automatic branch
deletion can remove a shared remote branch after a PR is merged, so confirm
ownership and recovery procedures before enabling it.

## Optional security and community settings

The owner may separately enable Discussions and Dependabot alerts/security
updates in GitHub settings after reviewing their operational implications.
Security advisories can be managed through the repository's Security tab.
These optional settings are not a substitute for the required merge controls.
