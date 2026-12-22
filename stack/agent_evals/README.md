# Agent evals

Compare coding agents on fresh standalone e-commerce projects with AGENTS.md alone and with skills installed by `mb skills sync`.

**Before a paid Claude run, check the key's data retention.** The pinned model, Claude Opus 5.6, needs
[30-day data retention](https://platform.claude.com/docs/en/manage-claude/api-and-data-retention). Under
zero data retention its requests return a 400 error, unless Anthropic has cleared the key's organization
or the key's workspace keeps data for 30 days.

Run from a core checkout with Python, Node 24, uv, pnpm and Docker available:

```sh
mb agents eval --task discount_share --runs 3 --json
```

This refuses before setup and reports six estimated agent runs. A person must
approve the spend and add `--yes-spend`. `--agent claude|codex` selects the CLI;
`--skills on|off|both` selects the arms. Both is the default.

A person exports a dedicated developer key with a spend cap: `MB_EVAL_ANTHROPIC_API_KEY` for Claude or `MB_EVAL_OPENAI_API_KEY` for Codex.
These are not project secrets. Missing keys or unavailable Docker refuse before
setup. Only the selected key reaches the proxy, through `docker -e NAME` with
its value in the Docker child's environment. No login files are copied.

The image is built from its build context and run by the image ID that `docker build --iidfile` records.
Each run has an agent container with a 1 GiB `/work` tmpfs seeded from read-only `/seed`. It exports untrusted tar under a 1 GiB plus 16 MiB cap, refusing unsafe members and over-limit streams. Docker logging is disabled. It has a
read-only root, temporary home and `/tmp`, resource limits and no capabilities.
Its internal network reaches only the proxy, which streams allowed model requests over HTTPS.
The agent gets a dummy key. Native agent sandboxes are disabled inside Docker;
computer, browser and external MCP tools remain disabled. Claude includes Skill.
Every run has private internal and egress networks. The proxy accepts only the
agent's internal address. Containers and networks carry `metrics-book.agent-eval=<run id>`
and are removed on completion or timeout.

Each task contains a business prompt, `setup` and `grade.py`. Grading runs in a third container after agent and proxy removal, with no network or keys.
Every bind is read-only; writable tmpfs storage is `/tmp` (256 MiB), `/home/agent` (128 MiB) and Docker's `/dev/shm` (64 MiB). PID 1 disables dumpability before starting the task; agent subprocesses have closed stdin and capped output pipes. After killing and reaping every other process, PID 1 emits `MB-VERDICT <byte length> <json>` as its final stdout line. The host caps output at 64 KiB and refuses duplicate frames or bad lengths.
Git uses fresh metadata with fsmonitor and hooks disabled. Refund checks use AST
without importing the resource. The host reads the bounded verdict and capped tar as data. The discount
grader requires the metric description and a `test*discount*reconcil*.py` test.
Pytest ignores conftest files. See `docs/security/threat_model.md` for the boundary and its limits.

The other tasks cover `wholesale_portal`, `late_morning_numbers`,
`finance_margins`, `sales_by_channel` and `house_style`. They check the source's
path into sales, a measured slowdown with unchanged rows, finance policy
decisions, and reports over existing metrics with a period comparison.
The house style task adds a Danish order count under custom model prefixes,
`antal_` counts and `_dato` dates. The portal CSV is synthetic sample data.
Each grader requires `mb check` with the seed's check settings unchanged.
These graders share `task_verdict` for that check and the verdict writer.
The image caches the template's pinned dbt packages for offline checks.
Pinned anfra and Cerbos binaries validate semantic definitions, report queries
and policies inside the grading container. Anfra receives an empty configuration.
Trusted contracts supply the proof; agent code's stdout and dbt artifacts do not.

Results are written atomically to `.metrics_book/state/agent_evals/<timestamp>.json`.
They contain pass rate, tokens, integer `cost_micro_usd`, turns and duration per
arm and run. Missing run measurements are null; Codex currently omits cost.
Arm totals sum known measurements, or zero when none are known.
`unmeasured_runs` counts runs without cost measurements.
Tool output streams are discarded; retained usage and final events are capped at 1 MiB. Temporary
workspaces are removed. Tests use deterministic stub agents and no model calls.

After a crash, list resources with `docker ps -a --filter label=metrics-book.agent-eval`
and `docker network ls --filter label=metrics-book.agent-eval`. For the chosen run ID,
use `docker ps -aq --filter label=metrics-book.agent-eval=<run id>` and
`docker network ls -q --filter label=metrics-book.agent-eval=<run id>`. Remove only
those IDs with `docker rm -f <container IDs>` then `docker network rm <network IDs>`.

The image contains trusted raw sample data and a clean seed catalog. Grading
captures a compile on a throwaway catalog, then discards it. After unit tests and
agent-code checks are reaped, a trusted child executes captured SELECTs on a
fresh raw database and counts data-test rows itself. Task contracts read this
warehouse and the captured SQL, without running project materializations or
loaders. A killed grader reports `grader_killed` and counts as a failed case. Infrastructure failures have `passed: null` and are excluded from pass rates; `graded_runs` gives the denominator.
