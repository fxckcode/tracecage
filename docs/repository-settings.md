# Repository settings

`bash scripts/configure-required-checks.sh` prints the exact GitHub API command without changing settings. After reviewing the existing protection and the CI job name, a repository administrator can run it with `--apply`. It replaces the required-check list with the `check` job from the GitHub Actions app and requires the branch to be up to date. Preserve any additional required checks manually before applying; this endpoint does not modify the pull-request protection settings.

The existing MIT license should be confirmed by the maintainer. Enable private vulnerability reporting or provide a maintainer-approved private contact as described in `SECURITY.md`.
