# Python

Python code here reads like the rest of the code base: typed, plain, with
errors that say what to do next, and tests that would fail if the code were
wrong. This holds for `apps/cli` (package `metrics_book`, command `mb`),
`stack/runner` (package `metrics_book_runner`, command `mbr`), the
template's sample data, and every project's `pipelines/` and `jobs/`.

## Toolchain

- Python 3.13 through uv. The root `pyproject.toml` is the uv workspace;
  run every tool as `uv run <tool>` from the repository root.
- A dependency is pinned exactly in the `pyproject.toml` of the package
  that uses it, and `uv.lock` is committed in the same change. DuckDB stays
  below 2 through the workspace constraint (`docs/specs/`, Versions).
- `ruff==0.17.8` formats and lints, `mypy==2.5.0` checks types,
  `pytest==9.2.0` runs tests. `mb fmt` and `mb check` run them for you.

## Style

- `ruff format`, 88 characters.
- `ruff check` with pycodestyle, pyflakes, isort, bugbear, pyupgrade,
  pep8-naming, simplify and ruff's own rules. `ruff.toml` at the root holds
  the exact set.
- snake_case modules, functions and variables; PascalCase classes;
  UPPER_SNAKE_CASE constants. Full words in names (`naming.md`):
  `schedule`, never `sched`.
- `pathlib.Path` for paths. No code names a path under `/data`: every
  location is a URI from config (`MARTS_URI`).
- Comments explain why. No comment that narrates the next line, no runs of
  "Step 1", "Step 2". A docstring goes on a public interface where the
  convention asks for one (`load_project` says what it searches and what it
  raises), never on a three-line helper.
- No docstrings, comments or type hints added to code the change did not
  touch.
- No emoji in logs, CLI output or comments. They break on some terminals.
- Match the code base. Before writing a helper, search for one: a second
  config loader or retry wrapper next to the first is a defect.
- No abstraction without a second use: no interface with one
  implementation, no factory for one type, no layer that only passes calls
  through.

## Types

- `mypy --strict` passes on every package.
- Every function signature is typed.
- Values passed between modules are `@dataclass(frozen=True)`, like
  `StackConfig` and `StepResult`.
- `Protocol` when there are two implementations, like `Warehouse` (one
  that builds on the server and one in the cloud). A test double counts as the second.
- `Literal` for a closed set of strings, matching the database's CHECK
  constraint where one exists:
  `Literal["schedule", "manual", "deploy", "bench"]`.
- `object` for a value you only pass along; `Any` only at an untyped
  library's edge.
- Never silence the checker. No `cast()` and no `# type: ignore` to make an
  error go away. A known typing bug in a library gets
  `# type: ignore[<code>]` with the reason and a link on the same line.

## Errors

- Handle an error where it can happen (I/O, parsing, the network, a child
  process, a person's input), with a decision for each.
- Raise a specific exception that names the file or thing and the problem:
  `ProjectError("stack.yml: schedules[0].cron has 4 fields; it needs 5")`.
- Never swallow a failure: no bare `except:`, no `except Exception: pass`,
  no `contextlib.suppress(Exception)`.
- No fallback that hides a bug. `.get(key, {})` on a value whose absence
  means the input is broken turns a loud failure into a quiet wrong answer.
- No `try` around code that cannot raise, and no check for a case that
  cannot occur.
- The database is the authority on what is valid. A CHECK or unique
  constraint refuses a bad write, and the code turns the constraint's name
  into a sentence. No second validator in Python that can drift from it.
- In the CLI, an error a person can fix prints one sentence (what is wrong,
  and the command to run next) and exits non-zero. A bug shows its
  traceback.
- A secret value never appears in an exception, a log line or a run's
  `log_tail`. The runner redacts every value named in `secrets.yml`, except one
  its entry lists under `plain_values`.

```python
# Wrong: a bad cron line becomes no schedule, and the job never runs.
try:
    cron = parse_cron(entry["cron"])
except Exception:
    cron = None

# Right: the person who wrote stack.yml learns which line to fix.
try:
    cron = parse_cron(entry["cron"])
except CronError as error:
    raise ProjectError(f"stack.yml: schedules[{index}].cron: {error}") from error
```

## Processes, SQL and the network

- A child process gets an argv list, never `shell=True`.
- SQL takes parameters (psycopg's `%s`, `psycopg.sql.Identifier` for
  names), never strings joined together or f-strings. semgrep refuses SQL
  built by concatenation.
- Jobs reaches sources and embedding providers. The api also reaches sign-in
  providers, CIMD documents and embedding providers. Its outbound controls
  and the configured OIDC exception are in the threat model (B6).
  Other containers have no internet route.

## CLI commands

- One module per command in `metrics_book/commands/`. A module that defines
  `app: typer.Typer` is a command group (`mb secrets list`); one that
  defines `command` is a single command (`mb check`).
- Every command takes `--json`. With it, the command prints exactly one
  JSON document to stdout and nothing else; keys are snake_case.
- The help text is the CLI reference in the docs, so write it for a reader:
  what the command does, then each option.

## Tests

- Tests get projects, images, wheels, Postgres, Cerbos and anfra from `stack/testkit`.
  `stack/testkit/tests/test_setup_guard.py` refuses other setup unless `docs/build/test-cuts.md` lists it with a reason.
- pytest, in a `tests/` folder beside the package, one `test_<module>.py`
  per module. Security tests sit there too and are named
  `<subject>_security_test.py`.
- Fixtures go in `conftest.py`; helpers the tests share (classes, constants,
  functions) go in a module beside it named for its folder,
  `<area>_support.py`. Never `from conftest import`: once two folders have
  a `conftest.py`, that name means whichever pytest imported first.
- Every test file's name is unique across the repository, for the same
  reason: two `test_cli.py` files stop pytest collecting both in one run.
  Name it after its package's module: `test_runner_cli.py`.
- Test first for a change in behaviour: write the failing test, watch it
  fail for the reason you expect, then write the least code that passes.
- Real dependencies: Postgres in a per-checkout `pgvector/pgvector:pg18`
  container, never a mock; DuckDB in a temporary directory; real child
  processes. A double only for what cannot run here: a third-party API
  (recorded responses) or the clock (pass the date in).
- Assert behaviour. No `assert True`, and no assertion that only checks a
  mock returned what the test told it to.
- A skipped test is a failed test. No `pytest.mark.skip` to get to green.
- Never special-case code for a test, and never edit a test to match broken
  code. A wrong test is changed on purpose, with the reason in the commit.
- While working, run the one test file you are touching
  (`uv run pytest apps/cli/tests/test_cli.py -q`), then `mb check --area` for
  the areas you changed. The tiers are in the core's `docs/agents/checking.md`.

## Done

- Run the command that proves it works and read its output before saying
  it does.
- Done means every caller updated, no TODO stub, no placeholder
  implementation and no scope quietly narrowed. Say exactly what is left.
