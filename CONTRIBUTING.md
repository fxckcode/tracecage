# Contributing to TraceCage

Please follow the [Code of Conduct](CODE_OF_CONDUCT.md). For vulnerabilities, see [SECURITY.md](SECURITY.md); do not open a public issue.

## Local development

Install [Bun](https://bun.sh/) and Docker, clone the repository, and run from its root:

```sh
bun install
bun run typecheck
bun run lint
bun run build
bun test
```

Tests that need Docker are opt-in: build the base image with
`docker build -t tracecage/base:latest docker/base`, then run `bun test` with
`TRACECAGE_DOCKER_TESTS=1` and `TRACECAGE_FIXTURE_IMAGE=tracecage/base:latest`. CI runs them
weekly and on demand (the "Docker tests" workflow), not on every pull request. Never include credentials or private trace data in fixtures or reports.

## Changes and pull requests

1. Discuss substantial changes in an issue first. Fork or create a branch from the current target branch.
2. Use descriptive names such as `feat/short-description`, `fix/short-description`, or `docs/short-description`.
3. Use Conventional Commit-style messages, for example `fix(core): handle invalid config`.
4. Add or update tests and documentation. Run the relevant checks above when available.
5. Open a pull request, link the issue, describe the change and any limitations, and complete the PR checklist. Respond to review feedback.

Contributions are accepted under the project's [MIT license](LICENSE).
