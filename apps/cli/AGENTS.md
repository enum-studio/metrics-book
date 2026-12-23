# apps/cli

`mb`, the command line for the stack: Python 3.13 with Typer, package
`metrics_book`, packaged as `metrics-book` but not yet published. It runs remote
commands through `/api/v1`, local commands on a checkout (`mb fmt`,
`mb check`, `mb templates`, `mb dev`, `mb skills sync`), and `mb init`,
which makes a project. The templates and our own skills ship inside it.
`mb upgrade` updates managed files; `mb verify-baseline` and `mb verify` read
production as `agent_readonly`. Host provisioning and `mb host-metrics` are operator-only.

Standards: `docs/standards/python.md`. Names: `docs/standards/naming.md`.

## Where things go

- `src/metrics_book/cli.py`: the Typer app. It registers every module in
  `commands/`: a module defining `app: typer.Typer` becomes a command group
  (`mb secrets list`), one defining `command` a single command
  (`mb check`). A module defining neither, or both, fails at start-up.
- `src/metrics_book/checks/`: what `mb check` runs. Each check is
  registered with its area and the paths it applies to. Every scanner runs
  from its pinned image, listed in `checks/tools.py`, with mb's configuration.
- `src/metrics_book/project/`: `load_project`, which reads and validates
  every project file.
- `src/metrics_book/schemas/`: the JSON Schema of each project file.
- `src/metrics_book/init/`: `mb init`, including the project's `AGENTS.md`.
- `tests/`, one folder per area of the package.

## Rules here

- Every command takes `--json`. With it, the command prints exactly one
  JSON document to stdout and nothing else.
- The help text is the CLI reference in the docs: write it for a reader.
- A skipped check is a failed check. A check that can run neither locally
  nor from its image fails with the reason.
- **The project format is a public interface.** Everything the core reads
  from a project (the folder layout, `stack.yml`, `secrets.yml`,
  `service_accounts.yml`, term frontmatter, our keys in
  `_meta.yaml`, the metric description shape) has a schema here and a
  version (`format: 5`). A change an existing project would fail is a major
  version, with an `mb upgrade` migration from format N to N+1 and its
  test.
- A project's `AGENTS.md` has one block between `<!-- metrics-book:begin -->`
  and `<!-- metrics-book:end -->` generated from the core; the rest is
  the organisation's. The managed block points to the standards and to the topic files in
  `.metrics_book/agents/` (`assets/agents/`); it does not repeat them.
- `mb secrets set` refuses a value given on the command line and refuses to
  run without a terminal. No command prints a secret value.
- Remote commands take their types from the API's OpenAPI file.

The secrets commands are a sensitive path: a change there gets the
security review in `docs/security/agents.md`, rule 3.

## Check

While you work, run the light set: the test files you touch, then `mb check`,
which runs the changed tests, the tests beside your changed files and the fast
suite.

```bash
uv run pytest apps/cli/tests/check/test_light_selection.py -q
uv run mypy --strict apps/cli/src/metrics_book
mb check
```

The whole CLI suite (`mb check --area`, or `uv run pytest apps/cli/tests -q`)
runs before a merge to `main`; maintainers run it.
