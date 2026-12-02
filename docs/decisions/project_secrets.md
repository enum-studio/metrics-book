# Restrict project secrets before the first release

Projects need `.github/CODEOWNERS` to own `/secrets/`, `/secrets.yml` and
`/.github/CODEOWNERS` before `mb check` or `mb build` passes. The generated
review owner placeholder is refused. Later rules cannot leave these paths
unowned. A refusal names the missing rule and suggests the exact line to add.
Reassigning a secrets path to another real handle passes this check on purpose.
That edit requires review by the existing CODEOWNERS owner. Only later rules
that empty ownership are refused. Documented placeholder owners are refused;
replace `<your-github-handle>` in a suggested line with your real operator.
The operator must enable required code owner review on main. These checks
cannot prove that GitHub enforces review or that an owner has write access.
Project secrets are pipeline credentials for jobs alone. They cannot configure
core services. The sops entrypoint also checks stored names against the image's
active manifest before decryption. Encryption to a public age recipient does
not authenticate the writer, so encrypted files require operator review.

A project may declare `DBT_ENV_SECRET_` names for its own dbt models, but not
the ones a warehouse fills in for its dbt profile: `WAREHOUSE_DBT_SECRETS` in
`apps/cli/src/metrics_book/secrets/manifest.py`. The runner inherits a declared
name from the jobs environment, so a project value could stand in for the key
dbt reads. `host_launch_security_test.py` collects every name a warehouse
module supplies to its steps and fails until each one is reserved. Revisit this
if the runner stops inheriting declared `DBT_ENV_SECRET_` names into dbt steps.

This restriction needs no migration in version 0.1.0.
`apps/docs/src/content/docs/changelog.md` still marks 0.1 as unreleased, and
this repository has no release tags. The shipped `examples/ecommerce/secrets.yml`
and the `mb init` asset both declare an empty list. `templates/` declares no
secrets manifest. `mb init` copies its asset unchanged. No released project
format shipped the broader declarations.

This exception stops being true when a release ships or a shipped example,
template or init asset declares an affected name or consumer. After that,
rule 16 requires a versioned migration for an incompatible project format
change. There is no `mb upgrade` command in this tree yet.

The api accepts only database hosts in the operator's `DATABASE_ALLOWED_HOSTS`,
passed through Compose from the machine's environment. Unset allows only
`postgres`. Set a comma-separated list of exact TCP host names or IP addresses
for managed Postgres, including every host used by `DATABASE_URL`,
`MIGRATOR_DATABASE_URL` and `AUDIT_DATABASE_URL`. An explicit list replaces the
default. Whitespace around entries is ignored; DNS case is ignored.
Allowed-list entries cannot include ports or wildcards. Socket paths and
multi-host connection strings are refused.
The api checks the effective host with pg's pinned connection-string parser,
including query overrides, and returns errors without the URL or password.
The setting is reserved: neither `secrets.yml` nor encrypted project files may
supply it. Code owner review and operator deployment controls still protect
changes to credentials for an allowed host. Revisit this when database failover
needs multiple destinations or the operator's DNS cannot be trusted.
