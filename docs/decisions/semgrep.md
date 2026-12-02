# Semgrep rule packs

Decided by Martin, 22 November 2026.

**The core repository's own scan skips the 53 registry rules that need a
framework module the core never uses. Every project still runs all 225 rules
of `p/python` and `p/typescript`.** The pin (`.semgrep/upstream.json`, synced
to the CLI's `semgrep_rules.json`) keeps full membership and lists the skipped
rules under `skipped_in_core`. `prepare_rules` drops them only when the scanned
root is the trusted core checkout (`is_trusted_core`), so a project cannot
claim the skip. Our own rules under `.semgrep/rules/` are untouched.

Martin's approval covered dropping rules for frameworks that appear nowhere in
the scanned code. That holds for the core, which a reviewer of each pull
request can check. It cannot hold for a project, whose `pipelines/` may use
SQLAlchemy through dlt's `sql_database` source, or pymongo, so projects keep
every rule.

## Which rules are skipped

A rule is skipped only when every match it can make names the framework's
module. Many framework rules do not: they match code by shape. For example,
the Django injection rules taint any parameter named `request`, the Lambda
rules match any `def $H(event, context)`, and the Express rules match any
`function ($REQ, $RES)`. Those would fire on core code such as
`stack/runner/src/metrics_book_runner/sync_worker.py`, which reads
`request.args`, so they stay: 99 of the 152 rules in the packs listed below.

`skipped_in_core` in `apps/cli/scripts/pin_semgrep_rules.py` decides this from
the rule YAML, so a re-pin computes the list again:

- a `pattern`, `pattern-inside` or regex needs the framework when its text
  names the module;
- a `pattern-either` needs it when every branch does;
- `patterns` needs it when one positive part does; a `pattern-not` never
  counts;
- a taint rule needs it when all its sources, or all its sinks, do.

A regex counts only when plain: with an alternative, a quantifier, a class
or a group flag it can match without the module. `test_the_skip_list_is_what_the_pinned_rules_say`
recomputes the list from the pinned archive, and
`test_no_core_code_names_a_framework_whose_rules_are_skipped` fails the day a
core file names a skipped framework's module.

| Rule prefix | Module named | Skipped | Kept (match by shape) |
|---|---|---:|---:|
| `python.pyramid` | `pyramid` | 14 | 2 |
| `python.pycryptodome` | `Crypto.`, `Cryptodome.` | 11 | 1 |
| `python.django` | `django` | 8 | 20 |
| `typescript.aws-cdk` | `aws-cdk` | 5 | 0 |
| `javascript.express` | `express` | 3 | 28 |
| `javascript.jsonwebtoken` | `jsonwebtoken` | 2 | 0 |
| `python.flask` | `flask` | 2 | 15 |
| `javascript.angular` | `@angular`, `angular.` | 1 | 2 |
| `javascript.argon2`, `javascript.chrome-remote-interface`, `javascript.deno`, `javascript.jwt-simple`, `javascript.passport-jwt`, `javascript.sequelize` | each name; `Deno.` for deno | 5 | 1 |
| `python.distributed`, `python.pymongo` | `distributed` or `dask`; `pymongo` | 2 | 0 |
| `javascript.aws-lambda`, `python.aws-lambda`, `javascript.intercom`, `python.fastapi`, `python.twilio`, `typescript.angular` | | 0 | 30 |

## Proof the frameworks are absent from the core

Each framework above appears in no `package.json` and no import of the core,
and in no lockfile except Express, at commit 8de3a9ef. Express is in
`pnpm-lock.yaml` only as a dependency of `@modelcontextprotocol/sdk` and a peer
of `express-rate-limit`, which the SDK pulls in. No code imports the SDK's
Express helpers: the api imports the SDK's `server/mcp.js`,
`webStandardStreamableHttp.js`, `client/streamableHttp.js` and `types.js`,
and is built on Hono.

For a JavaScript framework `<name>`, these print nothing, apart from Express's
lock entries:

```bash
git ls-files '*package.json' | xargs grep -n '"<name>"'
grep -n "^  '\?<name>@" pnpm-lock.yaml
git grep -n -E "from ['\"]<name>|require\(['\"]<name>" -- '*.ts' '*.tsx' '*.js' '*.mjs' '*.cjs'
```

For a Python framework `<name>`, with module `<module>`:

```bash
grep -n -i '^name = "<name>"' uv.lock
git grep -n -E '^\s*(import|from) <module>' -- '*.py'
```

`python.boto3` and `python.jwt` are not in the list: `uv.lock` holds boto3
and PyJWT through `snowflake-connector-python`. `javascript.jose`,
`typescript.react`, `python.cryptography` and `python.jinja2` are imported in
the tree. The runner imports SQLAlchemy to read published records through
dlt, so the core scan includes both pinned `python.sqlalchemy` rules.

## What it saves

Semgrep alone on the core at `--jobs 8`, 22 November 2026, with the same 15
findings each time:

| Rules | Wall seconds | CPU seconds |
|---|---:|---:|
| All 225 | 139 | 731 |
| Less 55 framework rules | 88 | 615 |

The run skipped 55 rules; the passport secret rule has been kept since.

## When it stops being right

Add a framework, an import of it, or a dependency that brings one into a core
`package.json` or lockfile, and its rules come back: remove its prefix from
`ABSENT_FRAMEWORKS` and re-pin. A reviewer of a pull request that adds such a
dependency checks this file. Projects are not affected either way.
