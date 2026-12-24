# Contributing to TraceCage

Please follow the [Code of Conduct](CODE_OF_CONDUCT.md). For vulnerabilities, see [SECURITY.md](SECURITY.md); do not open a public issue.

## Local development

The default branch currently contains documentation only; the Bun monorepo is being developed in [#19](https://github.com/fxckcode/tracecage/pull/19). After it lands, install [Bun](https://bun.sh/) and Docker, clone the repository, and run from its root:

```sh
bun install
bun run typecheck
bun run lint
bun test
```

Some integration tests require Docker and explicit opt-in; consult the tests and current documentation before running them. Never include credentials or private trace data in fixtures or reports.

## Changes and pull requests

1. Discuss substantial changes in an issue first. Fork or create a branch from the current target branch.
2. Use descriptive names such as `feat/short-description`, `fix/short-description`, or `docs/short-description`.
3. Use Conventional Commit-style messages, for example `fix(core): handle invalid config`.
4. Add or update tests and documentation. Run the relevant checks above when available.
5. Open a pull request, link the issue, describe the change and any limitations, and complete the PR checklist. Respond to review feedback.

Contributions cannot be offered under an open-source license until the maintainer selects and adds one.
