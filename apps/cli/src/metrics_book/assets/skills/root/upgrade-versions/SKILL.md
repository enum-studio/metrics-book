---
name: upgrade-versions
description: Bump one pinned Metrics Book component, rerun the compatibility probe and both warehouse end-to-end tests, and record evidence for review.
---

# Upgrade one pinned component

Read [the contribution guide](https://metricsbook.io/docs/project/contributing/),
[the core version contract](https://metricsbook.io/docs/concepts/core-and-projects/)
and [the security controls](https://metricsbook.io/docs/concepts/security/).
Read [the language standard](.metrics_book/standards/python.md).
In a project, identify the pinned core in stack.yml and propose the dependency
change in that core's repository. Put any required project migration in that
core's upgrade path.
In the core, read docs/build/README.md and set up the worktree's own environment
before running uv or pnpm. Read the Versions and probe sections in
docs/specs/2026-10-25-open-data-stack.md and docs/decisions/anfra.md.

Choose one component and explain why its compatibility evidence is sufficient.
Keep coupled pins together: anfra's image and SDK move in one change.
Keep the DuckDB constraint until the Versions section's blockers are resolved.
Move to a stable release, never a pre-release. Pin exact package versions, image
digests and Action or third-party skill SHAs.

Change the manifest and its lockfile together. Find every shipped copy of the
pin and run `uv run python apps/cli/scripts/sync_assets.py` for copied assets.
For a third-party skill pin, review the diff of `mb skills sync --update`, run
the command it ends with, which pins exactly that commit, then `mb skills sync`.

Run `uv run python stack/probe/run_probe.py` and inspect its recorded answers
against the spec's probe criteria, including publish visibility and query time.
Run `uv run pytest stack/e2e -q` on both duckdb and postgres, plus the changed
area's checks and `mb check --all`. Use containers named for this worktree;
remove only containers you started.

Record old and new pins, probe results, test counts and durations, and any
compatibility limit in the proposed change. Use the security-review checklist
for a sensitive path. A code owner reviews before merge. A failed probe or warehouse
run blocks the bump; do not loosen a test to make it pass.
