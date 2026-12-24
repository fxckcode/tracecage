# Repository settings

`bash scripts/configure-required-checks.sh` reads the existing `main` branch protection and prints the exact `gh api --method PATCH` command without changing settings. After reviewing the existing protection and the merged check list, a repository administrator can run it with `--apply`. It merges the `check` job from the GitHub Actions app (`app_id: 15368`) into the existing required checks (preserving all previously configured checks), enables `strict: true`, and exits without calling `PATCH` if the branch is already configured that way. This endpoint does not modify pull-request protection settings.

The existing MIT license should be confirmed by the maintainer. Enable private vulnerability reporting or provide a maintainer-approved private contact as described in `SECURITY.md`.
