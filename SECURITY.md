# Security policy

Report a vulnerability privately. Do not open a public issue or pull request for it.

## How to report

Open a private report through GitHub security advisories:
https://github.com/enum-studio/metrics-book/security/advisories/new

Include:

- what you found and which part it is in (api, CLI, runner, compose, an image)
- the version, or the commit if you built from `main`
- the steps to reproduce it, and what an attacker gains
- whether you plan to publish, and when

Test against your own local stack with sample data: `uv run mb dev up` in a clone of this repository starts it, as the [README](README.md#run-it-from-a-clone) shows. Never test against a deployment you do not run.

## What happens next

These are targets, not guarantees. This is a small team.

| Step | Target |
|---|---|
| We confirm we received your report | 3 working days |
| We tell you whether we accept it as a vulnerability | 7 days |
| A fix for a confirmed high-severity issue | 30 days |
| A fix for a confirmed lower-severity issue | the next minor release |

We keep you informed while we work. We fix the issue in private, release a patch version, and publish a GitHub security advisory. We credit you in the advisory unless you ask us not to. Please give us the time above before you publish your own write-up.

## What is in scope

The core, which is this repository and what it releases:

- the api (`apps/api`): sign-in, tokens, the MCP connector, `/api/v1`, the anfra proxy, authorization
- the CLI (`apps/cli`), including how it handles secrets
- the runner (`stack/runner`) and its warehouse modules
- the stack definition: `stack/compose.yml`, the Postgres roles and the container hardening
- the published images `ghcr.io/enum-studio/metrics-book-api` and `ghcr.io/enum-studio/metrics-book-jobs`, and the `metrics-book` package on PyPI

[docs/security/threat_model.md](docs/security/threat_model.md) lists who attacks the stack and what each control is for. The [security model](https://metricsbook.io/docs/concepts/security/) in the docs explains how data and access are kept.

## What is not in scope

- **An organisation's own project.** Its pipelines, dbt models, metrics, access policy, secrets and deployment belong to that organisation. Report those to them.
- **Other people's software.** A flaw in dlt, dbt, DuckDB, anfra, Better Auth, Cerbos or another dependency goes to the project that makes it. Tell us as well if our configuration makes it reachable, so we can pin a safe version.
- Findings that need access an attacker already has, such as root on the VM or a stolen admin key.
- Reports from an automated scanner with no demonstration that the issue can be exploited.

## Supported versions

Only the latest minor release gets security fixes. Until 0.1 is released, only `main` does.

| Version | Supported |
|---|---|
| the latest minor release | yes |
| older releases | no; upgrade to the latest minor |
