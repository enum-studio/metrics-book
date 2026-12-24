---
title: A VM with Docker Compose
description: Build from source, supply secrets, start the stack and put Caddy in front of the api.
---

Run the full stack on one Linux VM with Docker Engine 28 or newer and Caddy for TLS.
Compose preserves the internal networks, database roles, read-only roots and dropped capabilities in the security model.
Use persistent local storage and keep backups off the VM.
This guide builds the images from a reviewed core checkout. Each release also publishes signed images, the CLI and versioned docs; see [Upgrading versions](/docs/guides/upgrading/).
The operator runs every step on a production host or in a production account. The agent prepares the project and its pull request, then checks production read-only.

## 1. <span id="step-1"></span> Operator: Prepare the VM and project

Complete [the shared preparation](/docs/deploy/#prepare-a-project) on the VM, including secrets, sign-in and the local image build.
Point your domain's DNS records at the VM.
Allow inbound 80 and 443 for Caddy, and restrict SSH to your administration network.
Allow UDP 443 as well: Caddy [serves HTTP/3 by default](https://caddyserver.com/docs/caddyfile/options#protocols), which needs fewer round trips to connect, and browsers stay on HTTP/2 when that port is closed.
Leave the api bound to `127.0.0.1:3000`; publish no database, Cerbos or anfra port.
Expect Docker's Server version to be at least 28.
Keep crash handlers away from every container's memory and secrets: run `sudo systemctl disable --now apport.service`, put `kernel.core_pattern = core` and `fs.suid_dumpable = 0` in `/etc/sysctl.d/90-metrics-book.conf`, then run `sudo sysctl --system`.
Apport rewrites `kernel.core_pattern` at every boot while it is enabled. `mb verify` refuses a host whose pattern starts with `|` or `@` with `verify.host_crash_dumps`.

Cap what Docker keeps between deploys. Every `mb build` leaves build cache, and without a cap Docker keeps it until the disk is nearly full.
Put these settings in `/etc/docker/daemon.json`, beside any already there, then run `sudo systemctl restart docker`. If you already send logs elsewhere with another `log-driver`, keep yours and leave out the two log settings:

```json
{
  "builder": { "gc": { "enabled": true, "defaultMaxUsedSpace": "20GB" } },
  "log-driver": "json-file",
  "log-opts": { "max-size": "10m", "max-file": "3" }
}
```

The stack's own services already rotate their logs in `compose.yml`; the default covers any other container on the host.
Monitoring alerts with `metrics_book_disk_free_low` when less than 10% of the disk is free.

## 2. <span id="step-2"></span> Operator: Select all four images

In the project directory, set the non-secret deployment variables.
Replace the example origin with your domain.

```bash
export COMPOSE_PROJECT_NAME=acme_metrics
export MB_API_IMAGE="acme_metrics-api:$(git rev-parse HEAD)"
export MB_JOBS_IMAGE="acme_metrics-jobs:$(git rev-parse HEAD)"
export MB_ANFRA_IMAGE="acme_metrics-anfra:$(git rev-parse HEAD)"
export MB_CERBOS_IMAGE="acme_metrics-cerbos:$(git rev-parse HEAD)"
export PUBLIC_BASE_URL=https://metrics.example.com
```

Expect these tags to match `mb build`'s `images` exactly.
A missing `MB_*_IMAGE` stops Compose before it starts a container.

## 3. <span id="step-3"></span> Operator: Place sops keys or map environment names

For sops, have the operator transfer each container's key to `/etc/metrics-book/age/<container>.key` on the VM, mode 0400.
Keep the operator key off the VM.
The api key must be readable by uid 10001; jobs and serve_init use uid 1001, and anfra uses uid 1000.
Have the operator check ownership and permissions without opening a key.
Add the four lines `mb secrets init` prints to the host file `/etc/metrics-book/acme.env`, one per container, such as `JOBS_AGE_KEY_FILE=/etc/metrics-book/age/jobs.key`.
`compose.yml` mounts each key read-only at `/run/secrets/age.key` in its own container and no other; write no key mount by hand.
The entrypoint decrypts only its own encrypted file into its process environment.
Under sops nothing writes `/etc/metrics-book/acme.override.yml`; create it as `services: {}` so the start command finds it.

For env, use the override written by `mb secrets provision --compose-override` in shared preparation.
Provisioning rewrites that file on every run; keep operator-added mappings in a second file, `/etc/metrics-book/acme.local.override.yml`.
Map remaining project and sign-in names only to the services `mb secrets list` names.
For every provider, put these names-only mappings in `/etc/metrics-book/acme.local.override.yml`, alongside any extra mappings:

```yaml
services:
  api:
    environment:
      VICTORIAMETRICS_PASSWORD: ${API_VICTORIAMETRICS_PASSWORD:-}
  jobs:
    environment:
      VICTORIAMETRICS_PASSWORD: ${JOBS_VICTORIAMETRICS_PASSWORD:-}
```

These repeat env provisioning's service-qualified names.
For sops and Infisical, an absent host mapping becomes empty before the entrypoint loads its provider values.
Both providers preserve inherited names absent from their files or folders, so an implicit mapping would retain `prep`'s placeholder.
Compose merges it last, and provisioning leaves it alone.
Keep both overrides outside the project: `mb check` refuses an override beside `compose.yml`.

Size the stack from this VM, in the project's checkout. Jobs is where dlt and dbt build the warehouse; anfra answers every query; on a `postgres` warehouse the build runs in Postgres instead.

```bash
mb sizing apply --to /etc/metrics-book/acme.sizing.env --env-file /etc/metrics-book/acme.env --project-name acme_metrics --json
```

It reads the VM's memory and CPUs from `docker info` and the containers already running outside `acme_metrics`, and the warehouse from `stack.yml`. It keeps a reserve for the OS, Docker and Caddy and every other service's limit, and gives jobs, anfra and Postgres the rest, never less than they need on an 8 GiB VM. Postgres's memory settings, such as `shared_buffers` and `work_mem`, follow its limit.
Expect exit 0, `warehouse.value` your warehouse, and `services.jobs.memory_mib.value` near three quarters of what the other services leave, or on `postgres` `services.postgres.memory_mib.value` near three quarters; `--dry-run` shows the file as a diff first, and `mb sizing show` the same numbers with no file.
`sizing.host_too_small` means the VM has less than 8 GiB or 2 CPUs.
The file is the command's own and holds no secret; it refuses to write over any file it did not write, such as `acme.env`.
Run it as root so the file stays root-owned beside `acme.env`: compose reads it after `acme.env`, so a name written into it would override that file.
Run it again after every upgrade and after resizing the VM, then recreate them with `dc up -d jobs anfra postgres`. Recreating Postgres stops the api's reads for the seconds it takes to start.

Use the host file, the sized file and both overrides for every Compose invocation below:

```bash
dc() { docker compose --project-name acme_metrics --env-file /etc/metrics-book/acme.env --env-file /etc/metrics-book/acme.sizing.env -f compose.yml -f /etc/metrics-book/acme.override.yml -f /etc/metrics-book/acme.local.override.yml "$@"; }
prep() { VICTORIAMETRICS_PASSWORD=configuration-only VICTORIAMETRICS_ADMIN_KEY=configuration-only dc "$@"; }
```

To change the sizing, set a setting in `acme.env` with `mb sizing set`, such as `mb sizing set MB_STACK_MEMORY 50% --env-file /etc/metrics-book/acme.env --project-name acme_metrics --dry-run --json`, then rerun `mb sizing apply`.
`MB_STACK_MEMORY` and `MB_STACK_CPUS` set the whole stack's budget, `MB_STACK_CPU_MODE` is `share` or `cap`, and `MB_JOBS_MEMORY`, `MB_JOBS_CPUS`, `MB_ANFRA_MEMORY`, `MB_ANFRA_CPUS`, `MB_API_MEMORY`, `MB_API_CPUS`, `MB_POSTGRES_MEMORY`, `MB_POSTGRES_CPUS` and `MB_CERBOS_CPUS` pin one service. The API defaults to a quarter of the budget's cores, from 1 to 4, and to a sixteenth of the memory budget, up to 2 GiB; with more memory it runs more warehouse queries at once. Postgres and Cerbos get a quarter of the budget's cores, up to 4 and 2. Postgres gets a sixteenth of the memory budget, from 1 to 16 GiB, or on a `postgres` warehouse what an eighth each for jobs and anfra leaves.
`mb sizing set` refuses a value out of bounds and names one that passes; `mb sizing show --env-file /etc/metrics-book/acme.env --project-name acme_metrics --json` gives each value's source, rule and bounds.
Never set a memory to `0` or a negative number: `0` makes Compose drop that container's memory limit entirely, and every service must keep a limit.
A dbt build on DuckDB gives DuckDB the jobs limit, whatever set it, less `DUCKDB_HEADROOM_BYTES` (default 1 GiB). The headroom holds dbt itself and memory DuckDB does not count; it must be at least 512 MiB and leave DuckDB 512 MiB, or the build stops with `build.duckdb_headroom`. Raise it only if a build is killed for memory while DuckDB stays inside its budget.
A step the kernel kills for memory fails with `step.out_of_memory`, not `exited with code -9`. It names jobs' limit, the step's peak and DuckDB's limit, and suggests `mb sizing set MB_JOBS_MEMORY` with twice the current limit, rounded up to a whole GiB. If `mb sizing set` refuses that as `sizing.pins_exceed_budget`, raise `MB_STACK_MEMORY` instead, then `mb sizing apply` and `dc up -d jobs anfra`.
A step the host's out-of-memory killer takes while jobs stays under its own limit fails with `step.host_out_of_memory` instead: the VM ran out, and a larger `MB_JOBS_MEMORY` would make it worse. Free memory on the VM, or rerun `mb sizing apply`, which leaves room for what else runs there, and `dc up -d jobs anfra`.
Recreate the containers with `dc up -d jobs anfra postgres` after changing it. Under `mb dev up`, which sizes its own stack on every start, set an override in the shell or `.env.local`.

dlt keeps its working files on the build volume's disk while a pipeline loads, never in memory, and deletes them when the pipeline is done. Two settings in the same file bound that disk:
`LOAD_SCRATCH_CEILING_BYTES` is the most one pipeline's files may take, and `BUILD_DISK_FLOOR_BYTES` (default 2 GiB) is the free space every build step leaves: a load, the dbt build and the lake's own steps.
Unset, the ceiling follows the disk: when each pipeline starts, it is half the disk's free space above the floor, and never under 8 GiB. On a duckdb warehouse the other half keeps room for the rows the load writes on the same disk. `mb sizing show` names this rule. Set `LOAD_SCRATCH_CEILING_BYTES` to hold a pipeline to less, or to raise it past the measured value on a disk you know has room.
A load past the ceiling stops that pipeline with `load.scratch_ceiling`. A step past the floor stops with `build.disk_floor`. Either fails the run before anything is published. For a source whose first load is larger, give the VM more disk.
Neither reserves anything: between loads the folder is empty.
On DuckDB, a query too large for anfra's memory works on disk instead.
`ANFRA_SCRATCH_MAX_BYTES` (default 20 GiB) is the most all of anfra may use for that; a query that needs more is refused and the others go on. After changing it run `dc up -d`, which replaces `serve_init` and `anfra` together.
Each kept run also holds its marts as DuckDB tables, 0.9 to 1.8 times their Parquet.

anfra compiles queries with its Rust engine, which anfra's team confirmed on 16 December 2026 is safe to use. If a query that worked before an upgrade now fails to compile, set `ANFRA_NODE_ENV_ANFRA_AML_ENGINE=ts` in the same file and run `dc up -d` for the whole stack, so `anfra` and `api` change together, to go back to the older engine. It needs no new image. SQL and answers the Rust engine made are not used again, so every query then compiles once more.

`BUILD_DISK_FLOOR_BYTES` was `LOAD_DISK_FLOOR_BYTES` before DuckLake marts; rename it in the host file when you upgrade.

On the `duckdb` warehouse, marts are DuckLake tables in a folder on the build volume, `LAKE_URI` (default `file:///data/build/lake`). Publish copies each new file of the lake into a sealed generation on the marts volume and links the files an older generation already holds.
The runner writes the run's marts again as DuckDB tables, which anfra reads, in one file of about 0.9 to 1.8 times their Parquet. A run with 256 MB of Parquet or more is served first, from the Parquet, and its tables follow.
Size the disks for the lake's marts once, plus their sealed copies once, plus the files each of the three kept generations changed, plus the tables of every kept run in full: allow 1.8 times the marts' Parquet for each of up to four kept runs and one more for the run being published. Writing the tables needs twice the run's Parquet free above the floor on both disks, and four times when one disk holds the lake and the marts. Without that room it refuses with `build.disk_floor`: a run under 256 MB of Parquet is then not published and the last one stays served, and a larger one is served from its Parquet, slower. `mb sizing show` names this rule. A large project can give the lake a disk of its own, so a load's working files never compete with marts: mount that disk at `/data/build/lake` in the jobs service through `/etc/metrics-book/acme.local.override.yml`, and leave `LAKE_URI` as it is. Before the first build, make the disk's root owned by `1000:1000` with mode `2770`, as the build volume is: build steps write the lake as uid 1000, and the setgid group lets publish read it. The floor is then checked on both disks. Do not change `LAKE_URI` after the first publish: the served catalog records where its files live, and publish refuses a lake that moved (`publish.lake_refused`). The runner also refuses a `LAKE_URI` inside or around the marts, config, build artifacts, load scratch, sync state or backups folders (`lake.location_refused`).
`LAKE_CATALOG_MAX_BYTES` (default 1 GiB, between 1 MiB and 16 GiB) is the largest lake catalog publish reads. A value outside those bounds stops the runner with `lake.setting_out_of_range`.
`MAP_TILES_MAX_BYTES` (default 1 GiB, between 64 MiB and 4 GiB) is the most street map tiles the `map_tiles` job stores in Postgres for the places your map blocks name; a city takes about 8 to 45 MB. The job measures them before it downloads any, and refuses a larger set with `map_tiles.too_large`. Keep about three times the set free on the database's disk: while the job replaces a set, Postgres holds the old one, the new one and its write-ahead log. It reads `https://build.protomaps.com`, so the jobs container needs that host if you limit what it can reach. The tiles are not backed up: after a restore the job fetches them again.
The lake is not backed up. If it is lost, the next build restores it from the served generation, which holds its catalog and every file it serves.

Raw records rest on that disk while a pipeline loads, as the DuckDB build file and the backups do. The stack encrypts none of them at rest. Use the provider's encrypted disks, or LUKS on a disk you manage. Columns a project must never store are dropped or pseudonymized before the load instead (the pipelines standard, Before the load).

Compose interpolates the monitoring profile even while it is inactive.
`prep` supplies non-secret placeholders for configuration, stopped store creation and the explicitly named core services below.
Never use it to start VictoriaMetrics or vmalert.
Before starting api or jobs, supply the real VICTORIAMETRICS_PASSWORD in each service's provider scope.
The explicit mappings above keep the interpolation placeholder out of api and jobs, including when the provider omits this optional name.
Their entrypoints load it from sops or Infisical; under env, provisioning supplies the service-qualified host names.
After loading the provider, the entrypoint refuses the setup placeholder with `monitoring.password_placeholder` before api or jobs can start.
Set VICTORIAMETRICS_PASSWORD in that service's provider scope and restart it; the override mappings remain a second layer.
The native monitors receive their own credentials later.

Under Infisical, create `/etc/metrics-book/acme.override.yml` as `services: {}` and keep the mappings above in the local override.
Provision the Postgres host password file manually with the names in `mb secrets list`; `mb secrets provision` refuses Infisical.
Start each internal service with `mb secrets start --container serve_init --json` and then `mb secrets start --container anfra --json`, after Postgres is healthy in step 5.
The first command waits for serve_init to finish; anfra refuses unless it exited 0 on the selected jobs image.
`mb secrets start` gives Compose no env file, so anfra started this way keeps its 2048m, 2 CPUs and 20 GiB of scratch disk; `mb sizing apply` sizes jobs alone here.
Supply each service's own universal-auth identity through the operator's trusted host environment, scoped to its folder in one environment only.
Do not reuse an identity across environments.
Set MB_INFISICAL_DOMAIN as a literal in reviewed host configuration outside the project for every mb Infisical command and image build.
Never derive it from the checkout. A missing value or mismatch with stack.yml refuses before authentication.
From the operator's workstation, run `mb secrets check --json` first; remove every reported undeclared name from its Infisical folder.
The reviewed launcher authenticates once, checks one folder snapshot and injects that snapshot through a core-owned model of the selected service.
Use it for native monitors too; their runtime uses immutable read-only volumes.
A project Compose up must never recreate these Infisical services.
It refuses missing or empty required credentials before Docker. It starts no dependencies. A monitor's credentials come from its own Infisical folder, never from the host environment. `--dry-run` reports the selected container and project without provider or Docker calls.
It uses `stack.yml`'s name as the Compose project name; use that same name for the rest of the stack.
It ignores project `.env` and Compose overrides. Only PATH, HOME, Docker connection settings, MB_ANFRA_IMAGE, MB_JOBS_IMAGE and LOG_LEVEL reach Compose from the trusted host environment.
Two services accept more host settings. Restore also takes BACKUP_PATH, BACKUP_URI, RESTORE_DISK_FLOOR_BYTES, RESTORE_DATA_CEILING_BYTES and RESTORE_TIMEOUT_SECONDS.
Alertmanager also takes ALERT_RECEIVER, and mb itself reads MB_ALERT_SMARTHOST (below) before launching it.
The internal entrypoints fetch nothing and hold no identity. Do not launch them through a bare provider run.
Infisical email launches also require MB_ALERT_SMARTHOST as a reviewed literal outside the project,
exactly matching alert_email_smarthost. Never derive it from the checkout.

## 4. <span id="step-4"></span> Operator: Supply Postgres first-start passwords

Use the host file that `mb secrets provision` wrote, including with sops.
The command reports every generated or kept role password name; there is no password list to maintain by hand.
Expect initialization to create the app and warehouse databases, their separate roles and pgvector.
Initialization runs only on an empty `pgdata`; provisioning again does not rotate a live database.
Preserve a failed volume for diagnosis rather than deleting an existing database.

## 5. <span id="step-5"></span> Operator: Start Postgres and Cerbos, then set the proxy trust

Run from the project directory in the operator's configured launcher.
`--quiet` validates without printing resolved secrets.

```bash
prep config --quiet
prep up -d postgres cerbos
prep ps --all
prep create api
docker network inspect acme_metrics_edge --format '{{(index .IPAM.Config 0).Gateway}}'
```

Expect Postgres and Cerbos to become healthy.
On a VM that ran a stack from before 0.1, start Cerbos once with `prep up -d --force-recreate --renew-anon-volumes cerbos` instead, as [Changes after the first deployment](/docs/deploy/#changes-after-the-first-deployment) explains.
A bind error means `.metrics_book/stack/` is missing; deploy the complete project checkout, including managed files.
The gateway output is a candidate source address for host Caddy's connection through Docker's published port.
Set `TRUSTED_PROXIES` to the actual proxy peer IP or narrow CIDR seen by the api, using the gateway only if it is that peer.
Export `TRUSTED_PROXIES` in the same launcher before starting api.
Never trust `0.0.0.0/0` or `::/0`.
Production api startup refuses an empty or invalid `TRUSTED_PROXIES`.
`APP_ORIGINS` and `CONNECTION_ORIGINS` give this deployment its own origins for the apps and connections of the project, such as staging ones. Unset, the files' origins are used. Set each on both `api` and `jobs` with the same value. Once set, `CONNECTION_ORIGINS` names every connection, and a staging deployment holds its own secrets, since a signed token keeps its audience.
Export them in the same launcher before starting api and jobs.
If client-address checks see the proxy instead of the client, verify the peer and forwarded headers before granting access.

## 6. <span id="step-6"></span> Operator: Start the stack and run the first data chain

Before starting jobs, create its backup directory:

```bash
export BACKUP_PATH=/var/lib/metrics-book/backups/acme_metrics
sudo install -d -o 1001 -g 1000 -m 0700 "$BACKUP_PATH"
```

Jobs writes as uid 1001. Compose uses `create_host_path: false` and will not create this directory.
Arrange [off-machine encrypted backups](https://github.com/enum-studio/metrics-book/blob/main/docs/operations/backup-offsite.md) before business data.

For env and sops, the reviewed host launcher must also supply restore's four credential names listed by `mb secrets list`.
Restore has no decrypting entrypoint.
For Infisical, after the two reviewed internal starts, use `prep up -d --no-deps --wait --wait-timeout 180 api jobs restore_sandbox` in place of the first command below, then run `mb secrets start --container restore --json` with restore's own host identity.
Keep later starts scoped the same way so Compose preserves the internal services' injected environments.

```bash
prep up -d --wait --wait-timeout 180 api jobs anfra restore restore_sandbox
prep ps --all
prep exec jobs with_secrets.sh jobs -- mbr run chain --trigger deploy
```

Expect `serve_init` to finish with exit 0, api and anfra to become healthy, and jobs to stay running.
`serve_init` is a one-shot container; `Exited (0)` is success.
Anfra waits for it to succeed.
The entrypoint supplies secrets to this new process, including under sops; a plain `exec jobs mbr` would miss them.
Under sops or Infisical, a plain `docker compose exec` in api or jobs can see the container's `configuration-only` placeholder while the main process has the real value, so use `with_secrets.sh`.
The chain exits 0 after load, transform, tests, publish and catalog work.
Exit 1 means the chain failed; exit 75 means it could not acquire the build lock, so retry after the scheduled run finishes.
Do not treat an empty warehouse or a merely running worker as a passed data check.

## 7. <span id="step-7"></span> Operator: Put Caddy in front

Install Caddy as a host service with [its installation instructions](https://caddyserver.com/docs/install).
Replace `/etc/caddy/Caddyfile` with your domain and the api upstream:

```text
metrics.example.com {
    reverse_proxy 127.0.0.1:3000
}
```

```bash
sudo caddy validate --config /etc/caddy/Caddyfile
sudo systemctl reload caddy
curl --fail --silent --show-error https://metrics.example.com/health
```

Expect HTTP 200 and a valid certificate for your domain.
Caddy [obtains TLS certificates](https://caddyserver.com/docs/quick-starts/reverse-proxy) when DNS and ports 80/443 reach it.
A certificate error points to DNS or TLS setup; HTTP 502 means Caddy cannot reach the api.
`/health` checks Postgres; it does not prove a data query works.

## 8. <span id="step-8"></span> Operator: Bootstrap the first admin and check a governed answer

After the stack is healthy and migrations have completed, the operator stages the first admin.
Postgres publishes no port on the VM, so run bootstrap inside the jobs container, which reaches it on the data network.
In the operator's trusted launch environment, put the migrator login in `MIGRATOR_DATABASE_URL`; under env it is `API_MIGRATOR_DATABASE_URL` in the host file.
`-e` with a name alone passes it through without putting the value on the command line:

```bash
dc exec -e MIGRATOR_DATABASE_URL jobs mb access bootstrap --email admin@example.com --provider google --json
```

Use the intended admin address and the configured provider ID (`google`, `microsoft` or your `OIDC_PROVIDER_ID`).
The command takes no `--url`, issues no session and stages a claim that expires after seven days.
See [first-admin setup](/docs/deploy/#bootstrap-first-admin) for initialization and recovery behavior.
Agents do not run production bootstrap or receive the operator credential.

The named admin then signs in through that provider from their own terminal and runs a sample-template query.
Verified sign-in activates the pending claim. Later agent checks use read-only credentials.

```bash
mb login --url https://metrics.example.com --web --json
mb auth status --url https://metrics.example.com --json
mb query --url https://metrics.example.com --dataset ecommerce_sales --aql 'explore { measures { total_net_sales_excl_vat } }' --json
```

Expect device approval, a valid credential and a successful query with rows.
A 401 means the credential is missing or invalid; a 403 at sign-in can mean no assignment matched.
A query refusal can mean your roles lack access; check the committed policies before changing them.
A warehouse or semantic error after a successful login means the data chain or serving setup needs attention.
Save this sample result for comparison, then configure your own sources through reviewed project changes.
Arrange off-machine database and marts backups before loading business data.
Setup is not finished here: until step 9 runs, nobody is told when the disk fills up, a container stops or a job fails.

## 9. <span id="step-9"></span><span id="monitoring-on-the-host"></span> Operator: Turn on monitoring

The stack starts without monitoring, because its collector needs root on the host and its store needs two prepared volumes.
Until it runs, **Admin > Ops** lists Monitoring under "Not set up", and `mb verify` fails its `containers` and `crash_dumps` checks.

The operator installs a locally built wheel into root-owned paths before running mb as root.
The mb executable, its interpreter and package tree, and the uv used to install it must be writable only by root.
Build the wheel from the reviewed core with `uv build --package metrics-book --wheel`.
In the operator's root shell, use root-owned uv and Python to install that local wheel:

```bash
export UV_TOOL_DIR=/opt/metrics-book/mb-tool
export UV_TOOL_BIN_DIR=/opt/metrics-book/bin
uv tool install --python 3.13 /absolute/path/to/metrics_book-0.1.0-py3-none-any.whl
```

Use the wheel's actual path and version. The mb interpreter needs Python 3.13; the host proof scripts need system Python 3.11 or newer.
Return to the deployment shell for the steps below.
The installer copies the wheel's collector, proof scripts and `prepare_store.py` into `/opt/metrics-book/host-metrics/`.
Never run a project's copy of these scripts on the host.

```bash
sudo /opt/metrics-book/bin/mb host-metrics install --project-name acme_metrics --textfiles /var/lib/metrics-book/textfiles/acme_metrics --json
export MB_TEXTFILES_PATH=/var/lib/metrics-book/textfiles/acme_metrics
/opt/metrics-book/bin/mb fmt
prep --profile restarts_only create victoriametrics gatus
sudo python3 -I /opt/metrics-book/host-metrics/prepare_store.py "$(prep ps --all --quiet --no-trunc victoriametrics)" victoriametrics
sudo python3 -I /opt/metrics-book/host-metrics/prepare_store.py "$(prep ps --all --quiet --no-trunc gatus)" gatus
```

`/opt/metrics-book/bin/mb fmt` intentionally rewrites the production checkout with every formatter, including the monitoring renderer.
Run it as the deployment user and review its changes before creating the store containers.
The executable, interpreter and package tree are the root-owned installation above.
Use the `prep` helper from step 3 for store creation and inspection.
Under Infisical, monitoring credentials belong in each service's own folder, and `mb secrets provision` refuses that provider.
The commands create stopped containers that prepare only the persistent stores. They must not be started under Infisical.
A placeholder cannot reach a running monitor: `create` never starts anything, and `mb secrets start` launches from its own core model, which differs from this one, so Compose recreates the stopped container with that model and the monitor's real credentials from its Infisical folder.
After preparing both stores, Infisical operators start each monitor with its own host identity:

```bash
mb secrets start --container victoriametrics --json
mb secrets start --container vmalert --json
mb secrets start --container gatus --json
mb secrets start --container postgres_exporter --json
mb secrets start --container alertmanager --json
prep --profile restarts_only up -d --no-deps node_exporter
mb secrets check --runtime --json
```

node_exporter uses neither placeholder, so `prep` here changes nothing it runs with.
Supply the independent MB_INFISICAL_DOMAIN and, for email, MB_ALERT_SMARTHOST settings described above.
Never use project Compose up for these five services, including during a later deployment.
The runtime check inspects mount metadata for all five native monitors under stack.yml's Compose project name, including stopped containers.
It refuses binds, missing or duplicate monitors, writable or overlaid runtime mounts, inconsistent digest-name labels and storage with driver options.
It makes no provider call and does not read volume contents or validate images, entrypoints, commands or running state.
The trusted launcher checks runtime bytes before authentication; the mount check detects checkout binds on the four monitors with runtime mounts.
It cannot detect Compose recreation of postgres_exporter, which has no runtime mounts, and is not an attestation against Docker administrators.
Restarting a container started by that launcher preserves its validated runtime volume.
After a deployment that changes monitoring, rerun the five mb secrets start commands above, then the runtime check.
A passing metadata check does not show that new configuration is live.
For env and sops, use the reviewed host launcher that supplies each native monitor's declared environment names.
Env provisioning puts the generated native credentials in the host file; sops native monitors require the operator's launcher to decrypt their host-only files into the environment.
They have no decrypting entrypoint. Include the scrape key, exporter DSN, Gatus token and selected receiver credential as listed by `mb secrets list`.
Do not use `prep` for this start:

```bash
dc --profile restarts_only up -d --no-deps victoriametrics node_exporter vmalert gatus postgres_exporter alertmanager
```

Pass each full 64-character container id to `prepare_store.py`.
Production `--textfiles` must use the fixed host path above, with root-owned parents.
The checkout's absolute `/srv/acme_metrics/.metrics_book/stack/monitoring/textfiles` path is a development placeholder, not an accepted production installer path.
Confirm node_exporter's actual `/textfiles` mount matches `MB_TEXTFILES_PATH`; deployment does not validate that setting.
Then retain proof from the real VM in new files in a root-owned mode-0700 evidence directory:

```bash
sudo install -d -m 0700 /var/lib/metrics-book/evidence
sudo /usr/bin/python3 -I /opt/metrics-book/host-metrics/prove_host_unit.py --project-name acme_metrics --textfiles /var/lib/metrics-book/textfiles/acme_metrics --json-out /var/lib/metrics-book/evidence/host-unit.json
docker inspect --format '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "$(prep ps -q node_exporter)"
sudo /usr/bin/python3 -I /opt/metrics-book/host-metrics/prove_host_usage.py --seconds 120 --allow-with-stack --node-exporter-url http://NODE_EXPORTER_IP:9100/metrics --json-out /var/lib/metrics-book/evidence/host-usage.json
```

Replace NODE_EXPORTER_IP with that internal address. Run usage proof on a quiet VM.
A stale host textfile fails the unit proof and the doctor's `containers` check.
Check the result: **Admin > Ops** shows server load and no Monitoring row under "Not set up".
The first restore test runs by itself at 03:00 UTC on the 1st of the month; an operator runs `mb ops restore-test` to have one sooner.
After deployment follow [read-only verification](/docs/deploy/#changes-after-the-first-deployment), using `--first-deploy` only the first time.

## Alert preview allowance

The Alert rules screen previews each listed alert over its last periods, and
those previews count against an allowance of their own, so a person's own
queries are never starved. Only a person in the browser draws on it. An API
key, a service account, `mb` and MCP pay every preview from their ordinary
query limit, 60 queries a minute.

The allowance is a multiple of that query limit:
`MB_ALERT_PREVIEW_QUERY_MULTIPLE`, default 8 (480 queries a minute), from 1 to
16. The operator owns it. Set it on the api service in your Compose override
and recreate the api; a value outside the bounds refuses startup. Lower it
when anfra is busy with previews, raise it when a team watches many change
alerts. A preview that does not fit is refused whole with `rate_limited`,
before it reads anything.

## App token allowance

An app with its own backend asks for a token each time its page calls that backend.
`MB_APP_TOKENS_PER_MINUTE` says how many one person may ask for in a minute, over all
their apps: default 120, from 10 to 1200. The operator owns it. Set it on the api
service in your Compose override and recreate the api; a value outside the bounds
refuses startup. A request over it is refused with `rate_limited` and `Retry-After`.

On an open demo with an app that takes guests, all guests share one count:
`MB_APP_GUEST_TOKENS_PER_MINUTE`, default 600, from 60 to 6000. Set it the same way. A
request over it is refused with `demo_busy` and `Retry-After`.

## Record read allowance

A page reads records once for each chart that shows notes, and an app reads them with
`mb.records`. `MB_RECORD_READS_PER_MINUTE` says how many such reads one person's browser
may make in a minute, over all pages and apps: default 600, from 60 to 6000. Set it the
same way. It does not count what `mb`, a service account or an assistant reads.

## App read allowance

An app shows governed numbers through the reads its file declares. `MB_APP_READS_PER_MINUTE`
says how many queries one app's reads may run for one person in a minute: default 30, from
1 to 600. A read of one dataset is one query. Calls, refused ones too,
are held to ten times that: for one person, and for an app's server one count for each
person whose token it holds.
`MB_APP_SERVER_READS_PER_MINUTE` says how many calls one app's server may send in a minute, for
all its people together, with an API key or a key pair: default 1200, from 120 to 12000. Each
person's own count comes first, so one person's loop stops at theirs. It must be at least
twenty times `MB_APP_READS_PER_MINUTE`, or the api does not start. It counts declared reads only; an API key's other requests,
besides the work calls below, keep their limit of 120 a minute.
`MB_APP_READ_KEYS` says how many keys one read may name: default 200, from 1 to 1000.
`MB_APP_READ_ROWS` says how many rows one read answers: default 1000, from 1 to 1000.
The operator owns them. Set them the same way. Every query of a read also counts against
the person's own query rate.

`MB_ASSISTANT_TOOLS` says how many of the project's own tools one assistant's list holds:
default 40, from 1 to 200. The operator owns it. Set it the same way. An app whose tools do
not all fit is left out whole, and the list tells the assistant which app that is.

`MB_ASSISTANT_REQUESTS` says how many changes the assistants of one person may ask them for at
once: default 20, from 1 to 200. The operator owns it. Set it the same way. Each waits for the
person for a day, under Alerts, and one more is refused until some are answered.

## App work allowance

An app's server says what waits for its people. `MB_APP_WORK_PER_MINUTE` says how many pieces
it may set or end in a minute: default 600, from 60 to 6000. `MB_APP_OPEN_WORK` says how many
pieces one app may have open at once: default 10000, from 1 to 100000. Past it a new piece is
refused with `app_work_limit` until one is ended. `MB_APP_MESSAGES_PER_DAY` says how many messages
one person gets from one app in a UTC day, by email and Slack together: default 20, from 1 to 200.
`MB_APP_MESSAGES_PER_DAY_TOTAL` says how many everyone together gets from that app in the day:
default 2000, from 1 to 20000. They leave one at a time, in one queue with digests and question
messages. Past either the work is still listed and no message is sent. An API key's work and people calls are not
among its 120 a minute: they stop at ten times `MB_APP_WORK_PER_MINUTE`, counted apart from its
reads. The operator owns them. Set them the same way.

## Public sample demo

Follow the [public demo runbook](https://github.com/enum-studio/metrics-book/blob/main/docs/operations/public-demo.md).
`stack/dev/demo.sh deploy <version>` builds each release's demo from the published wheel with sample-only data on fresh volumes, checks it as an anonymous visitor, then switches the edge to it.
Remake a public demo for each upgrade; do not upgrade its existing warehouse.

## Early access cloud warehouses

Both cloud warehouses remain in early access, not yet supported. No real-account query is proven here.
The optional overlay uses a relay between two internal networks. The gateway
shares no network with anfra and needs no Landlock or special kernel ABI.
The pinned socat 1.8.1.3 relay ran 32 children with a 64-PID limit under hardening.
Peak memory was 7.51 MiB on native arm64 and 28.83 MiB on emulated amd64,
under its 64 MiB cap. Its 32-child limit exceeds the gateway's 16 tunnels.
Across repeated runs of 16 tunnels blocked both ways, peaks reached
16.22 MiB on native arm64 and 30.63 MiB on emulated amd64.
Direct capacity refusals are coded 503 responses. Canal-query can reduce a proxy
refusal to "...: Forbidden" (422 query_failed).

With the gateway down the relay accepts and closes, so the driver retries.
The server did not answer within 45 seconds in the security recheck.
The API's anfra deadline is 30 seconds; its message does not name the gateway.
With the gateway stopped, the real API and a pinned engine with a throwaway source
fixture returned HTTP 502 `engine_unavailable` after 30.02 seconds: "The query
engine did not answer. Retry in a few seconds."
That deadline bounds the response, not the warehouse work. In the recheck,
14 aborted queries kept dialling for about 18 minutes. Thirty raised anfra from
372 to 470 MiB. When the gateway returned, ten attempts reached it within
30 seconds, so abandoned queries could run and bill. These used stand-ins.
Anfra status stays healthy. The relay healthcheck now dials the gateway directly
with socat and fails when it is unreachable. Alerting and upstream retry
cancellation still need separate work.
Docker Engine 28 already exceeds the Engine 26 minimum for volume subpaths.
Use Compose 2.35 or newer.

Export the four MB_*_IMAGE values and COMPOSE_FILE printed by mb build before
running docker compose up -d. In --json, compose_file is separate from images.
An explicit -f takes precedence over COMPOSE_FILE. The `dc` function in step 3
supplies -f for both `dc` and `prep`, so add the gateway file right after
`compose.yml` in the `dc` function:

```bash
dc() { docker compose --project-name acme_metrics --env-file /etc/metrics-book/acme.env --env-file /etc/metrics-book/acme.sizing.env -f compose.yml -f compose.warehouse_gateway.yml -f /etc/metrics-book/acme.override.yml -f /etc/metrics-book/acme.local.override.yml "$@"; }
```

DuckDB and Postgres use compose.yml alone and need no gateway file.
