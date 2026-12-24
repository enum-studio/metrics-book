# Contributing to Metrics Book

This page tells you how to set up, how to check a change, and how a pull request is reviewed. Agents and people follow the same rules; [AGENTS.md](AGENTS.md) holds them in the form an agent reads.

## Agree first

Anything beyond a small fix starts with a [bug report](.github/ISSUE_TEMPLATE/bug.yml) or [proposal](.github/ISSUE_TEMPLATE/proposal.yml). Agree on the change before building it. A typo, a broken link or a bug fix with its test can go straight to a pull request. Questions go to [GitHub Discussions](https://github.com/enum-studio/metrics-book/discussions).

## Set up and check

Fork the repository, clone your fork and create a branch for your task. Read the root [AGENTS.md](AGENTS.md), the one in each area you touch, and the standards they name in [docs/standards/](docs/standards/).

You need:

- [uv](https://docs.astral.sh/uv/), which installs Python 3.13 for you
- Node 24 and pnpm 11. Run `corepack enable` once, and Node 24's Corepack installs the pnpm version `package.json` pins.
- Docker, for `mb dev up`, the tests that need Postgres, Cerbos or anfra, and `mb fmt`, which runs shfmt from its pinned image. The light set runs without it (`mb check --no-docker`), but `mb fmt` and the pre-commit hook fail on shfmt until Docker is running.
- For the secrets and agent-settings tests, which the light set leaves out: `sops`, `age` and the Codex CLI at the version [docs/build/README.md](docs/build/README.md#toolchain) pins. A test that needs one of them fails with the command that installs it.

Then, from the repository root:

```bash
uv sync
pnpm install --frozen-lockfile
```

`uv sync` installs the `mb` CLI and the runner from this checkout into `.venv`, with the formatters, linters and test tools. It does not put `mb` on your `PATH`: run it as `uv run mb <command>`, like any Python tool (`uv run <tool>`), or activate the environment with `source .venv/bin/activate` and type `mb`. The commands on this page use `uv run`.

`uv run mb dev up` starts the whole stack in Docker, built from your checkout and run on `examples/ecommerce/`, with sample data. Ports, the compose project name and volumes come from a hash of the checkout's path, so several checkouts can run side by side. Stop it with `uv run mb dev down`, or throw the data away with `uv run mb dev reset`.

Development uses sample data and the `env` secrets provider with `.env.local`, which git ignores. Never put production data or a production key in a checkout. If you need a real source, use that system's test account and your own development key.

### Check your change

```bash
uv run mb fmt                     # applies every formatter
uv run mb check --dry-run --json  # selected tests, reasons and tests left for area runs
uv run mb check                   # the light set for your change
uv run mb check --no-docker       # the light set when Docker is unavailable or in use
```

`mb check` measures your change from the merge base of your branch and `main` or `origin/main`, whichever is closer, and fetches nothing. In a clone of this repository, `git fetch` is enough to keep it right. In a fork, `origin/main` is your fork's, so keep your local `main` at the upstream one, or the light set also selects everything merged since it last moved: add the remote once with `git remote add upstream https://github.com/enum-studio/metrics-book.git`, then run `git fetch upstream` and `git branch -f main upstream/main` before you branch or check.

Install the pre-commit hook with `pnpm exec lefthook install`. It runs `mb fmt --check` and `mb check --staged --no-tests` before each commit, so a commit runs no test. Run the light set on your branch before you open a pull request. If `mb check --no-docker` left tests out, say which in the pull request. Add the area's checks for changes to dbt models, API routes or security tests. You do not need a full run before review: maintainers run it before merging.

On GitHub, a pull request gets a light gate that finishes in under a minute: zizmor on the workflows, ruff, Prettier on the files you changed, a few fast file checks, the page preview bundle check, the look's two file checks, and the type check of the web app and the api with ESLint on the files you changed there. The heavier set (mypy, the fast suite, ESLint on every file and the API and web unit tests) runs only before a release, so run `mb check` yourself.

### Test tiers

Run the light set on your laptop: the smallest tier that catches your change. The full suite, tier 3, runs once on a test VM before a merge to main, and maintainers run it. [Test architecture, D9](docs/specs/2026-11-17-test-architecture.md#d9-agents-run-the-light-set-the-full-suite-runs-once-at-the-merge-to-main-martin-19-november-2026) says who runs which tier and why. The times below are targets.

| Tier | Time | Runs |
|---|---|---|
| 1 | under 2 minutes | `mb check`: lint and types for changed files, changed and adjacent tests, and the fast suite |
| 2 | minutes | the changed dbt models and everything downstream on sample data, api tests against real Postgres, and the security tests of the areas you changed |
| 3 | about 20 minutes; no check over 30 | `mb check --all --e2e`: the full merge gate, end to end on `duckdb` and `postgres` |

Agent evaluations run when their inputs change in a light or area run, and in the full release proof (`release.py verify --heavy`, `test-vm.sh release`), which also selects the full warning and upgrade coverage. That proof runs only when a maintainer asks: a tag needs the release checks and targeted test VM runs that [docs/decisions/release.md](docs/decisions/release.md) names, not a full suite. On Linux, Docker proofs and full runs can use the repository's [test image](stack/dev/README.md), so the host needs only Docker and git.

Postgres in tests is real, never a mock. A skipped test counts as a failed test.

## When an agent writes the change

The agent reads the root `AGENTS.md` and each area's `AGENTS.md` before starting, and follows [docs/standards/](docs/standards/). It never reads or writes a secret value. The person opening the pull request reads the diff and answers for the change. The template asks which agent wrote it, with its name and model, or "none".

## The pull request

Make one branch per change, cut from `main`, and open one pull request for it. Write each commit subject as an instruction that names the change: "Exclude test orders from net sales". Open a pull request from [the template](.github/pull_request_template.md). It asks for what changed in business words, the layers touched, the checks you ran and their result, `expected_changes`, and whether a security review was done.

A pull request to `main` merges once the Sign-off, Python, Format and Workflows checks are green, and only as a squash. No approval is required; a maintainer merges it. [CODEOWNERS](.github/CODEOWNERS) names the maintainer who looks after the sensitive paths, Martin Brummerstedt. Agents propose; people merge.

A change that would make a closed period's number differ lists that metric under `expected_changes`. After a change is deployed, `mb verify` fails any other closed-period number that moved.

## Sign-off

Every commit needs a [Developer Certificate of Origin (DCO)](https://developercertificate.org/) sign-off. It certifies your right to submit the contribution under its licence. No separate contributor agreement is needed.

Use `git commit -s` to add `Signed-off-by: Your Name <you@example.com>`. The name and email must match the commit's author. The pull request gate checks every commit, including a bug fix or a change written by an agent.

The sign-off and the commit's author are public once the pull request is open, and stay in the history after it merges. To keep your personal email out of them, commit as your GitHub noreply address: run `git config user.email <id>+<username>@users.noreply.github.com` in your clone, with the address from your GitHub email settings ([Setting your commit email address](https://docs.github.com/en/account-and-profile/how-tos/email-preferences/setting-your-commit-email-address)).

## Releases

Releases use semantic versions: patches fix bugs, minor versions add compatible features, and major versions break compatibility. A breaking project-format change must ship its `mb upgrade` migration and migration test in a major version. Release packaging, `mb upgrade`, `mb verify-baseline` and `mb verify` are implemented. A maintainer tags each release; see [Upgrading versions](apps/docs/src/content/docs/guides/upgrading.md) for the release artifacts. Anything deprecated keeps working, with a warning, for one minor version.

## Who decides

Enum Studio maintains the core, and its maintainer, Martin Brummerstedt, decides what goes in. Look for issues labelled `good first issue` or `help wanted` to find work suited to newcomers and their agents.

## Security

Never read, print, log or commit a secret value. Add the secret's name to the project's `secrets.yml` and ask a person to run `mb secrets set`.

A security test is never deleted, skipped or loosened to make a change pass. Security tests sit beside the code they guard and are named `*_security_test.*`; `git ls-files '*_security_test.*'` lists them. If one must change, explain why in the pull request; a maintainer approves it.

A change that touches auth, access, the anfra proxy, secrets, MCP, compose networks, database roles or the guarded fetcher gets a security review before it is called done, and updates `docs/security/threat_model.md` when a trust boundary moves. The full rules are in [docs/security/](docs/security/).

Report a vulnerability privately, not in an issue or pull request. [SECURITY.md](SECURITY.md) says how.

## Licence

Metrics Book is Apache-2.0. Under section 5 of the licence, your contribution is offered under the same terms.

## Conduct

Everyone taking part follows the [Code of Conduct](CODE_OF_CONDUCT.md).
