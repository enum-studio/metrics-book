# Workflow

mb writes this file and `mb upgrade` rewrites it, so never edit it by hand.
Read it before you run a development chain, a full refresh or a partial build, start monitoring in development, run `mb check`, or enable the anonymous demo.

### Workflow

Run a development chain without changing its schedule: `mb dev run chain --wait --json`.
The command is local to this checkout. A failed run names its step; read more
with `mb dev logs jobs`. A second pending chain returns `dev.chain_running`;
wait for the first to finish and retry.

An incremental model whose column was removed or changed type is rebuilt from
scratch on a deployment, in the jobs service, only when a person asks for it:
`mbr run chain --args '{"full_refresh": true}' --json`.

A change to a model's code needs no new rows. On a deployment, when a person
asks for it, a chain can build only what changed from the rows already loaded:
`mbr run chain --args '{"select": "fct_orders+", "skip_load": true}' --json`.
It refuses unless the last load of all sources finished, and any later load of some
of them passed. Load times stay as they were. A change to a pipeline needs a chain that loads.

To load one source more often than the chain does, add an entry to `schedules` in
`stack.yml` with `job: load` and `sources: [shopify]`, naming packages in `pipelines/`.
It loads these and no other, and builds nothing. A job of the project's own gets the
same list as `ctx.args["sources"]`. `mb check` refuses a name that is no package.

`mb dev up --with-monitoring --json` starts the baseline, provisions throwaway
credentials through the local dev API, then starts the six-service
`restarts_only` profile. It requires dev admin access and a monitoring service
account in `access/`; it never creates git access declarations.
Set `MB_DEV_NAMESPACE` to a unique lowercase slug when parallel runs need
separate compose names and ports.
Startup runs `mb access bootstrap --if-needed` locally under both dev sign-in
locks to stage a pending dev admin. Initialized state requires an existing
live dev admin claim. Startup never invokes recovery.
A warehouse requiring outbound queries uses `compose.warehouse_gateway.yml`.
`mb build` prints the required COMPOSE_FILE beside its four image values.
Commit before `mb build`: it refuses a file that goes into an image and is not as
the commit has it (`build.uncommitted_files`). `mb dev up` runs the files as they are.
`mb dev` adds the overlay at every stage. Other warehouses do not need that file.
Default `mb dev up` leaves monitoring disabled. The private credential file
and profile metadata stay under `.metrics_book/state/dev/`. Down and logs
recover the profile from metadata without reading credential values.
Monitoring templates ship with mb. Budget rules come from this project's
`perf/budgets.yml` through `mb fmt`. `mb check` refuses stale rendered files
with the command that regenerates them.
Configure Alertmanager's test receiver in the optional `stack.yml` block:
`monitoring: {alert_receiver: webhook}`. Email additionally uses
`alert_email_to`, `alert_email_from`, `alert_email_smarthost` and
`alert_email_username`; `traefik_metrics_url` enables the optional scrape.
`external_check_url` is the https status page (no credentials, query or fragment)
of a check outside the VM. Never use a ping or heartbeat URL: those carry a
credential in the path. It is recorded, not verified or fetched, and without it
`mb ops doctor` warns with a `no_evidence` row and `mb ops doctor --strict` exits 1.
Strict refuses an api missing the row; upgrade the api.
These public settings stay in git. Keep credential names in `secrets.yml`.
For development only, put receiver values in the gitignored
`.metrics_book/state/dev/receiver.env` (mode 0600), never `.env.local`. It is passed as a
Compose interpolation file only with `--with-monitoring`; only Alertmanager's
explicit environment mapping receives those values. `mb fmt` writes the
tracked, deterministic `runtime/` files for deployment without a CLI on the VM.

```bash
mb fmt             # every formatter
mb check           # format, lint, types and tests of what changed
mb check --all     # everything, with the security scanners
mb check --only <name> --json  # re-run one failing check
```

`mb check --json` keeps full `findings`, including Semgrep file, line, rule and
`what` (message), and `test_failed` entries naming tests even at a deadline.
`mb check` writes each run to `.metrics_book/state/check/progress-<UTC time>-<pid>.jsonl`; the newest file is the latest run, and its final `finished` line marks completion. Each check adds a `started` line when it starts and its result when it ends, so a stopped run still shows what passed, what failed and what was running.

`mb check` and `mb build` refuse directories, external or invalid links and special
files at project-file paths as `project.input_type`. An internal link to a regular
file can pass `mb check`; image COPY has narrower link support, and the jobs
image refuses a `warehouse_drops.yml` link. Prefer regular files for image inputs.
Move the named blocking input itself aside without following links, then restore
the required directory or regular file at that path.

Anonymous demo access needs `access/anonymous.yml` (`version: 1`, `roles: [viewer]`)
and `ALLOW_ANONYMOUS_ACCESS=1`. `mb check` refuses other roles
(`anonymous_role_not_viewer`), sources that differ from the installed sample template
(`anonymous_needs_sample_data`), and project secret keys (`anonymous_paid_key`).
The required check runs on every change and cannot be disabled. Data, policy
and page files, goals, actions, records, connections and alerts must match the installed
sample template or mb init byte for byte, with no extras. `shell.yml` may set only its
default period and comparison. `labels.yml`, `access/domains.yml` and
`access/policy_tags.yml` stay as installed, and `conventions.yml`, `syncs.yml` and
`access/apps.yml` are refused. The project has no search provider and only the
default DuckDB warehouse settings
(`anonymous_not_sample_project`). `mb build` checks before baking the file into
the image. Startup checks a nonempty, entirely template-labelled catalog.
Use a fresh demo volume: converting a real project can retain old rows.
The check prevents mistakes, not an owner deliberately opening their own data.
The lock only names installed templates; their sample marker, version, bytes and
hub packages come from the installed mb. No secret files are allowed, apart from
the empty directory marker written by mb init. Generated outputs excluded from
images are ignored; the shipped dbt package lock is compared. Startup refuses
MB_SEARCH_PROVIDER and requires every catalog label to name a shipped sample
template. It cannot inspect warehouse rows.
An owner can deliberately bypass the build check with a stock Dockerfile's
ANONYMOUS_ACCESS build argument, a volume mounted over
/project/access/anonymous.yml on a closed image, a compose override mounting
another volume, a changed mb or a custom Dockerfile. Every bypass also needs
ALLOW_ANONYMOUS_ACCESS=1. Always start the demo from a fresh volume.

Never enable it for real data.
