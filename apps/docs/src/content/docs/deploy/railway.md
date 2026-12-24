---
title: Railway
description: Build five self-contained images and deploy a Postgres warehouse with Railway service variables.
---

Railway requires a **Postgres warehouse**, the **env provider**, and images with anfra's data source and Cerbos's policies and server configuration baked in.
There is **no network separation**: every service can reach every other service.
Compose's read-only root filesystems and dropped capabilities do not carry over.
Database roles, per-container secrets, Cerbos authorization, api authentication and the guarded fetcher still apply.

The Railway build packages anfra's password-free data source, Cerbos's policies and server configuration, and Postgres role initialization.
Anfra starts with `--no-apps --no-mcp` and `ANFRA_HIDE_ERROR_CAUSES=0`: the api redacts infrastructure from anfra's errors before a caller reads them.
Its `/repo` and baked data source are root-owned and read-only; the rest of the root filesystem remains writable.
Build these images from the reviewed core checkout.

The operator runs every step on a production host or in a production account. The agent prepares the project and its pull request, then checks production read-only.

## 1. <span id="step-1"></span> Prepare a build machine and project

Follow [the shared preparation](/docs/deploy/#prepare-a-project).
Set `warehouse.type: postgres`, keep `warehouse.settings: {}` and set `secrets.provider: env` before building.
Have the operator plan separate service variables for every name from `mb secrets list --json`.
Expect the Postgres warehouse names to appear in that list; their absence means the warehouse setting was not changed.
DuckDB cannot work here because its Parquet hand-off needs a volume shared by jobs, serve_init and anfra.

## 2. <span id="step-2"></span> Operator: Create a Railway project and plan its services

Use the Railway dashboard with your account.
Plan five services named api, postgres, anfra, cerbos and jobs. There is no serve_init.
Railway uses `<service>.railway.internal` for service discovery and has no Compose startup dependencies.
Use [Railway's Compose migration guide](https://docs.railway.com/guides/docker-compose) for the service, variable and volume controls.
Expect separate service definitions, not a running Compose application.
Do not expose Postgres, anfra or Cerbos with public domains or TCP proxies.

## 3. <span id="step-3"></span> Build the five images

```bash
mb build --core ../metrics_book_core --target railway --platform linux/amd64 --json
```

Expect five commit-tagged images under `images`, including `MB_POSTGRES_IMAGE`.
Keep the baked commands and entrypoints; no shared mounts or serve_init are needed.
Omitting `--core` needs published core images, which are not available yet.

## 4. <span id="step-4"></span> Operator: Transfer the images and configure storage

Tag and push all five images to a registry Railway can pull, then select each exact tag in its service.
Use the built postgres image, which carries the role init scripts and Compose's health check.
Attach a [Railway volume](https://docs.railway.com/guides/volumes) to postgres at `/var/lib/postgresql`.
Keep anonymous mode off with this separate Postgres volume: its disk is outside the API guard, which samples `/`.
`RAILWAY_RUN_UID=0` is required on postgres and jobs; this path still starts as root before the entrypoints drop privileges.
Postgres needs root to prepare Railway's root-owned empty volume.
Without the override, uid 999 exits with `mkdir: cannot create directory '/var/lib/postgresql/18': Permission denied`.
Jobs has no shared marts volume. Its local marts root is owned by 1001:1000
at mode 2750 after the trusted root bootstrap: group 1000 reads it, and only the
worker writes it.
The bootstrap needs transient CHOWN and drops it before the worker or steps.
Railway capability handling remains a runtime verification item below. Set `BUILD_ARTIFACTS_URI=file:///tmp/build/artifacts`.
Backups, the restore test and the monitoring profile do not run here.
Expect separate app and warehouse databases, separate roles and pgvector in the app database.
First-start initialization requires a fresh database volume; changed variables do not rotate existing passwords.

## 5. <span id="step-5"></span> Operator: Set variables per service

The operator provisions outside the project, using Railway's Postgres host name:

```bash
mb secrets provision --host-env /etc/metrics-book/railway.env --compose-override /etc/metrics-book/railway.override.yml --postgres-host postgres.railway.internal --json
```

The mode-0600 host file holds role passwords and service-qualified logins and generated secrets.
For a non-default Postgres host, provision also adds `DATABASE_ALLOWED_HOSTS` unless the operator already set it.
Set api's `DATABASE_ALLOWED_HOSTS=postgres.railway.internal` from that host-file entry.
The default allows only `postgres`; keep this setting outside project secrets.
The names-only override maps client logins and generated secrets; it does not map postgres.
Give the postgres service every `*_PASSWORD` from the host file under its own name.
These are the 12 names in `stack/compose.yml`:

```text
POSTGRES_PASSWORD
MIGRATOR_PASSWORD
API_RW_PASSWORD
AUDIT_WRITER_PASSWORD
JOBS_RW_PASSWORD
WAREHOUSE_PASSWORD
WAREHOUSE_READER_PASSWORD
WAREHOUSE_DIAGNOSTICS_PASSWORD
WAREHOUSE_PUBLISHER_PASSWORD
BENCHMARK_OWNER_PASSWORD
BACKUP_READER_PASSWORD
POSTGRES_EXPORTER_PASSWORD
```

Give no other service those names.
For the other services, transfer values privately using the generated override's mappings.
Neither file goes in git.
Do not upload the override as Railway configuration or give every service the whole host file.
Ignore mappings for absent services. Supply remaining project and sign-in secrets only to their declared services.
Use `<service>.railway.internal` for private discovery.
Set api's `ANFRA_URL=http://anfra.railway.internal:7878`, `CERBOS_URL=http://cerbos.railway.internal:3592`, `PUBLIC_BASE_URL` and a verified narrow `TRUSTED_PROXIES` range for Railway's proxy.
Select api's public domain with target port 3000; configure production sign-in for that origin.
`APP_ORIGINS` and `CONNECTION_ORIGINS` give this deployment its own origins for the apps and connections of the project, such as staging ones. Unset, the files' origins are used. Set each on both `api` and `jobs` with the same value. Once set, `CONNECTION_ORIGINS` names every connection, and a staging deployment holds its own secrets, since a signed token keeps its audience.
Keep `/project` as `PROJECT_ROOT` in the project images.
anfra compiles with its Rust engine, which anfra's team confirmed on 16 December 2026 is safe to use. To go back to the older one, set `ANFRA_NODE_ENV_ANFRA_AML_ENGINE=ts` on anfra, wait until it is healthy, then set `ANFRA_AML_ENGINE=ts` on api. Set both, in that order: otherwise api can keep serving answers the Rust engine made.
Expect startup to refuse missing credentials or invalid proxy trust; never bypass this with development sign-in.

## 6. <span id="step-6"></span> Operator: Start dependencies explicitly, then check a query

Bring Postgres and Cerbos up first, then api so migrations finish before jobs starts.
Start anfra and jobs with their baked commands; jobs runs `mbr worker --with-scheduler`.
Configure retry and restart handling per service; Railway does not honor `depends_on`.
Expect healthy dependencies and a running worker.
In jobs run `with_secrets.sh jobs -- mbr run chain --trigger deploy`; expect exit 0 before accepting answers.
Repeat the [VM health and device login checks](/docs/deploy/vm/#step-7) and the [metric-query check](/docs/deploy/vm/#step-8) against Railway's domain.
HTTP 502 means routing or service startup failed; a query error after login means serving, warehouse access or the chain failed.
Follow [read-only verification](/docs/deploy/#changes-after-the-first-deployment) with a person's `agent_readonly` key:
capture `mb verify-baseline` before merge, then run `mb verify --without-host-inventory` with the merged SHA, baseline and saved PR body.
The first time use `mb verify --sha MERGED_SHA --first-deploy --without-host-inventory --json`.
Container health is reported as no evidence without host inventory.

`stack/e2e/test_railway_images.py` proves the five images run on one Docker network without host or shared mounts.
It checks image users, Postgres health, a governed query against raw sums, Cerbos denial, disabled anfra MCP and absence of throwaway secrets in image layers.
It does not prove Railway's runtime behavior.
Martin must still verify volume ownership, `RAILWAY_RUN_UID`, image `USER` and Railway's handling of image `VOLUME` instructions.
The B12 checks in the [threat model](https://github.com/enum-studio/metrics-book/blob/main/docs/security/threat_model.md#b12-railway-deployment) remain open:
private DNS, IPv6 and TLS, public exposure, Postgres capabilities and shared memory, and Docker health-check execution.

For Martin to verify on Railway:

- Confirm jobs stays running and its deploy log has no `inherited hard
  RLIMIT_CORE is 0` line. With hard 0 the root entrypoint refuses before
  launching the secret provider and the container restarts, so an
  in-container limits check cannot run there, and Railway cannot run jobs
  safely until its hard core limit is above 0.
- Separately read `cat /proc/1/limits` in the api and anfra containers and
  confirm their hard core limits are not 0. Compose ulimits do not apply to
  those containers on Railway either, and nothing else checks their limits.
- Before an early access BigQuery or Snowflake trial, confirm Railway can mount a
  private tmpfs at `/run/anfra_credentials`, owned by anfra's uid 1000 with
  mode 0700, mounted only by anfra. The base image has no such mount.
  Without it, cloud anfra refuses with `output=not_private_tmpfs`, exit 1,
  and cannot start. The cloud Railway image build remains unproven.
