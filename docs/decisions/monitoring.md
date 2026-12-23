# Refuse Telegram and bound native receiver exposure

Probe evidence hashes only probe.py, probe.yml, host_metrics.py and the
Postgres image value used by the probe. Tests and unrelated services do not
decide its measurements. Stale inputs fail with their names and the command
to re-record on a quiet machine. Narrowing the list preserves recorded hashes.
The restore evidence covers its own checksummed age release, not the jobs
image's rebuilt age. Proving the latter requires a new encrypted round trip.
This scope stops being right when the probe reads another measurement input.

Telegram is unavailable. Use email, Slack or a controlled webhook.

The 2026-11-01 security review measured nine warning lines containing a
synthetic Telegram token in 40 seconds of unreachable delivery. Telegram puts
the token in its URL path. Native `bot_token_file` does not redact those errors.
This refusal stops being right when a pinned upstream release passes failed
URL delivery tests and a security review accepts its redaction.

Alertmanager v0.34.1 was measured redacting synthetic Slack and webhook
URL paths for unreachable, DNS and malformed host failures at default and debug
log levels.
These are measured cases, not a guarantee that every failure is redacted.
At v0.34.1, both native receivers were measured logging a synthetic private
path when a controlled stub echoed it in its error body. Slack has not been
shown to echo its own path. A custom webhook might. At v0.34.1, email's
measured successful delivery and rejected DATA response did not log its synthetic
password; this does not cover every SMTP server response or an encoded credential
echoed by a server.
Every run checks URL failure redaction and the echo residual for both URL
receivers at debug level. Every run also checks rejected delivery and private
secret files for email, Slack and webhook. URL failure redaction and the echo
residual at default level, plus successful delivery, remain measurements at
v0.34.1 rather than checks on every run.
The pinned version is v0.35.1. A review of its source on 23 December 2026 found
the same redaction and no new line that logs a private URL or a password. It has
not been measured yet.

Keeping Slack and webhook is acceptable while webhook endpoints are under
operator control and do not echo paths in error responses. It stops being
acceptable when an endpoint outside our control echoes request paths. That
requires upstream response-body redaction or a reviewed receiver change.
Martin accepted this receiver response-body residual on 22 November 2026, under these conditions. Telegram remains refused.

The entrypoint refuses a nonnumeric receiver port before native parsing can
log it. Receiver and Traefik URLs are capped at 2048 characters. Length
refusals report the measured length. Every public setting refusal reports its length, never its value.
The mounted receiver selection must match `ALERT_RECEIVER`; its required
variable is checked by name before readiness. No secret value is printed.
Native `auth_password_file`, `api_url_file` and `url_file` read private tmpfs
files, mode 0600 under umask 077. Secrets are removed from the environment
before exec. Webhook bearer-file support remains absent. Templates and fixed
entrypoints use immutable read-only runtime volumes under the Infisical host launcher.
Env and sops use reviewed checkout binds. Native images stay pinned; there are no wrapper images.

Every public setting refuses native environment expansion. Traefik's literal
host and path are restricted; its scrape keeps only `traefik_.*`. Gatus checks
public API health and authenticates every reviewed job endpoint, using native
underscore-to-hyphen endpoint keys. Every job mbr reports has an endpoint,
because Gatus answers 404 to a key it does not list; only scheduled jobs
carry a heartbeat. API metrics use one native credential.

Value alerts hold for two minutes. Security event counter alerts remain
immediate. Missing-series rules have no additional hold after lookback.
They wait until VM has observed node scrapes for two minutes at first boot;
this also covers a new VM observing an older exporter. Subsequent missing
observations keep the existing lookback detection delay.

`metrics_book_host_core_handler_enabled` fires when
`metrics_book_host_core_handler == 1` for two minutes. It uses the default
Alertmanager receiver, like `metrics_book_host_inventory_stale`.
It catches apport restoring a pipe core_pattern at reboot after a safe
`mb verify`. A person disables apport and persists a file core_pattern on
the host, as the doctor's `crash_dumps` suggestion describes.

`metrics_book_anfra_process_down` fires when fewer anfra processes answer than
`MB_HOST_ANFRA_PROCESSES` sets, for two minutes. `/health` stays up while one of
them answers, so pages only get slower and the health alert stays quiet. The api
counts from how many should run, because Docker's DNS drops a stopped
container. With one process, both alerts fire when it is down.

Restart alerts require an observed start-time variation as well as `changes`,
so a first constant observation is not a restart.

Freshness and transform-budget rules require a successful runner `chain` or
`transform` observation retained in the last 31 days. A project that has never transformed stays quiet.
A custom job that builds outside those two names needs a universal durable
API `metrics_book_transform_last_success_timestamp_seconds` metric before
it can use this gate reliably. The same gap applies after VM history expires
or is rebuilt. That durable metric is not implemented. Other
budget evidence semantics, including quiet query `no_evidence`, remain intact.

Disk absence is checked independently for `/` and `/data`. Both are required
mounts. The pinned native node_exporter command includes overlay and those mountpoints.
The approved restarts_only profile forbids host-root and host PID access.
Native node_exporter includes its own root and the exact `/data` observation
mount. The fixed bind source `./monitoring/filesystem` is empty except for its
directory marker. The reading describes the filesystem holding the project
directory. This stops being right when the Docker data root is on another disk.
The fix then is a reviewed bind on that disk, not a variable.
Compose binds textfiles read-only at `/textfiles` in node_exporter. The default
is `./monitoring/textfiles`, shipped by mb init under `.metrics_book/stack/`.
Production sets `MB_TEXTFILES_PATH=/var/lib/metrics-book/textfiles/<project>` to
read the installed collector's output. See "Install the host unit" below.
The older host-root probe does not authorize that mount in compose.
Docker Desktop does not prove Linux systemd or cAdvisor collection.

New Docker volumes start root-owned. Before the first native store start,
the host creates the declared VictoriaMetrics and Gatus containers with compose,
then runs the installed wheel's `prepare_store.py` with `python3 -I` and
the full container ID and service name for each. Project copies are never
executed on the host.
The script uses only the standard library; isolated mode prevents a planted
module beside it from shadowing a standard library import. Docker's
archive-copy API creates a `store` subdirectory owned by 65534 with mode
0700 inside each named volume. Existing store contents remain intact.
No root process, helper image or extra service runs. The native test
exercises this provisioning on its own volumes. The operator runs the installed
helper on the VM; production installation remains unproved.

Jobs joins monitoring_ingest with VictoriaMetrics and Gatus alone. The API
and the six monitors remain on monitoring. VictoriaMetrics requires Basic
authentication except for health. Its server environment maps
VICTORIAMETRICS_PASSWORD to httpAuth_password. VICTORIAMETRICS_ADMIN_KEY maps
to snapshotAuthKey, forceMergeAuthKey, forceFlushAuthKey,
search_resetCacheAuthKey, reloadAuthKey, pprofAuthKey, flagsAuthKey,
configAuthKey and deleteAuthKey. These exact flags were measured on the
v1.154.1 image. In the source of v1.159.0 they cover the same endpoints. From
v1.158.0 an endpoint that changes something refuses a GET, so our checks post. Only VictoriaMetrics receives the admin key; no client
needs any administrative endpoint or deletes series. The API and both jobs
pushes send the Basic header, and vmalert's datasource, remoteWrite and
remoteRead use that same password through native environment flags. Missing
passwords refuse Compose configuration; development generates throwaway values.
The core secrets manifest declares both names and their explicit mappings.

The hourly series limit is 10,000 and the daily limit is 20,000, respectively
4.45 and 8.90 times the measured 2,246-series normal stack. The margin allows
normal growth and daily churn without admitting the measured 220,000-series
attack. VictoriaMetrics logs that excess new series are dropped and exposes
its hourly and daily series-limit drop counters on /metrics. The import may
still answer 204; a successful HTTP push is not proof that a new series was
stored. Existing admitted series continue landing. An operator must investigate
series churn and missing observations before explicitly reviewing a new limit.
These bounds stop being right when measured legitimate cardinality reaches
them. They bound new series, not the rate or size of writes to existing series.

Alertmanager's receiver file on private tmpfs is an exception to rule 12's
environment-only storage. The entrypoint removes the receiver secret from
its process environment before exec. Docker retains the original environment
in container config, and docker exec inherits it. Host Docker authority can
read it. The anonymous image volume at /alertmanager is replaced with tmpfs.

The API, jobs worker, vmalert and VictoriaMetrics hold VICTORIAMETRICS_PASSWORD.
Project job modules execute inside the worker and see it in os.environ; they
are trusted project code that holds the build lane's allowed secrets. The shared
password permits reads, exports and writes: a measured export returned 2,246
series, and /target_response returned the API's bearer-only metrics, including
service account names and expiry times. Forging up and
gatus_results_endpoint_success every 2 seconds hid a real API outage for
351 seconds; both alerts delivered 176 seconds after forging stopped. A forged
job_exit_code delivered metrics_book_job_exit_failed. Before the series limits,
a 220,000-series push killed VictoriaMetrics with exit 137. The password cannot
delete history or use the separately keyed admin endpoints. A run_step child
gets a scrubbed environment. The runner is non-dumpable, so a step child
cannot read /proc/<ppid>/environ. The worker/scheduler uid 1001 and step uid 1000
boundary now also closes the crontab, ptrace, provider-file and signal routes.

Monitors and the API can still silence Alertmanager, and monitors can reach the
exporter's unauthenticated probe route. Those are trusted callers; jobs has no
network route to either. Jobs and Gatus hold GATUS_TOKEN, which can forge a
jobs_chain success (measured HTTP 200) but cannot update api_health (HTTP 404).

mb init creates a mode-0700 backups directory and ignores it in git. Opening
a development stack also creates it after a clean clone and preserves an
existing directory's mode. An existing project needs the gitignore entry and
VICTORIAMETRICS_PASSWORD and VICTORIAMETRICS_ADMIN_KEY supplied before its
updated Compose file parses; replace the old VICTORIAMETRICS_DELETE_AUTH_KEY
name with VICTORIAMETRICS_ADMIN_KEY. A deployment outside mb dev must create
the backups directory with mode 0700 before Compose starts.
The optional `monitoring` block in `stack.yml` holds public receiver and Traefik
settings. Its absence uses the reviewed defaults. Credentials remain declared
in `secrets.yml`. Runtime files are deterministic tracked deployment inputs,
rendered by `mb fmt` from these declarations and project budgets. Rendering
does not read shell settings. The operator provisions backup ownership for uid 1001
as described in `docs/operations/backup-offsite.md`.

`config.py --check` requires an explicit destination and otherwise exits 2.
It compares bytes, the exact file set and executable modes. A normal render
replaces a validated destination inside the project from an empty staging
directory, removing extras there. Every existing path component and descendant
must be a real directory or regular file. Symlinks, special files and destinations
outside the project are refused before staging or removal. `mb check` passes
the deployed `runtime/` destination and selects deleted paths, missing outputs
and projects nested in a repository. A project cannot masquerade as core by
adding `stack/compose.yml`. Checks call the installed renderer directly, without
executing a script selected from the repository. Repair commands use isolated
Python to exclude module shadows beside project files.

The checkout filesystem and textfile bind sources must be real directories holding
only an empty regular `.gitkeep` when checked and before dev activation. Production
selects its installed textfile directory through `MB_TEXTFILES_PATH`. When this
setting is in mb's own environment, checks require a compose project directory
under `/var/lib/metrics-book/textfiles`, root-owned parents and a monitor-owned
mode-0755 leaf. They do not inspect the value the deploying compose process uses.
Regular collector output is allowed there. Host
scripts, units and the Alertmanager entrypoint must match installed wheel bytes
and git file modes, with special permission bits refused.
Wheel builds independently reject extra assets and symlinks, including directory
links. `mb host-metrics install` installs wheel copies into root-owned paths
outside the project: `Group=docker` grants root-equivalent authority.

Development preflights the declared dev administrator before starting baseline
services. Bootstrap uses the real API account and Cerbos decision, then activates
the complete profile. Private mode-0600 profile metadata contains no token.
The synthetic monitoring env file and optional git-ignored
`.metrics_book/state/dev/receiver.env` are Compose interpolation inputs only
when monitoring is selected. Only Alertmanager receives receiver credentials;
api and jobs never load this file. Missing monitoring env files are omitted
from down and logs. Inherited monitor and receiver credentials are removed
from both host subprocess paths. The receiver file must be a single-link,
owner-held mode-0600 regular file under owner-controlled directories without
symlinks. It accepts only the three receiver credential names, so it cannot
override bootstrap credentials. `mb dev up` refuses every ALERT_* assignment
in `.env.local` before starting baseline services. Public setting refusals
report length so misplaced credentials cannot enter command output.

API auth counters initialize reviewed routes at zero. Pinned VM `increase()`
can under-count a reset inside the window: prior 100 followed by 90 returned
0 in the recheck. It also cannot recover events before the first scrape.
These alerts are advisory. This stops being acceptable when security response
requires complete burst detection across process restarts. That requires a
proven reset-correct expression or durable counters, with catalogue review.
Backup reporting uses job gauges, not new in-process counters.

The receiver names are `ALERT_SMTP_PASSWORD`, `ALERT_SLACK_WEBHOOK_URL` and
`ALERT_WEBHOOK_URL`. The profile mounts private tmpfs and Alertmanager's fixed
entrypoint, and gives monitoring egress only to Alertmanager. B8 records pin
provenance; B10 records tmpfs, environment cleanup, metric provenance, host
mounts and the receiver response-body residual. Security re-review is required
before merge, including the exact compose and public health expectations.


Native monitors and restore use `mb secrets start --container <container>` under
Infisical. Each launch authenticates as that container's host identity, exports
its folder once and checks the same snapshot before passing it to Compose.
A core-owned model selects only that service and starts no dependencies.
Monitor runtime starts at .metrics_book/stack/monitoring/runtime. Before authentication,
the launcher reads and checks bytes and modes against the installed core renderer.
It stages that snapshot in a content addressed volume mounted read only at /config.
Restarts keep the same bytes. Changed files and corrupted existing volumes refuse.
Project Compose overrides cannot replace the model.
The shared host environment allowlist excludes proxies and Compose controls.
Restore alone accepts the operator's explicit backup path, backup URI and disk
and timeout settings. Alertmanager alone accepts ALERT_RECEIVER for drift checks.
No service receives the provider identity or token. Other providers use reviewed
operator startup. Provider tests use a controlled CLI fixture, not a real server.
This stops being right when native startup needs a different reviewed runtime
model or additional operator settings.

MONITORING_API_KEY, DATA_SOURCE_NAME, VICTORIAMETRICS_PASSWORD and
VICTORIAMETRICS_ADMIN_KEY are optional in the global secrets check so existing
format 1 projects keep passing. An enabled monitor needs its credential:
VictoriaMetrics' password and admin key retain Compose's fail-closed `:?`
checks, an absent scrape key cannot authorize API metrics, and an absent
exporter DSN cannot log in to Postgres. Production installation is operator-only.
Postgres' first start requires the host-held POSTGRES_EXPORTER_PASSWORD;
that password also exists inside the exporter-only DSN in its provider folder.
Native SOPS files use the host operator key only. Entrypoint containers keep
their individual age keys. Postgres receives no provider key, file or identity.

Shared names in native folders must have identical values. mb secrets check
compares their digests and refuses mismatches before a person launches them.
SOPS files with an undeclared name now fail mb secrets check and mb check.
Declare that name for its actual entrypoint consumer in secrets.yml or delete
it from the encrypted file. This intentionally tightens format 1 checks to
refuse a previously accepted scope expansion.

Host checks and formatters run Python tools with `-I`. Project modules cannot
shadow their imports. The host-file comparison and monitoring drift check are
required checks; `checks.off` cannot disable them. Standards checks remain
optional. Automatic dev core discovery trusts only the running package's own
source checkout. Selecting a different checkout requires explicit `--core`.
Formatters exclude symlinked files, including in dry runs. Budget rules and
runtime configuration are staged together and restored together if replacement
fails. Impossible schedules remain parseable so a worker continues past a bad
entry; project checks and monitoring preflight refuse that entry.

Infisical email launches bind `alert_email_smarthost` in the validated runtime bytes
to the literal MB_ALERT_SMARTHOST in reviewed host configuration outside the project.
Missing, empty or different values refuse before authentication without printing either.
Never derive the host setting from the checkout.
Env and sops rely on review: changing `alert_email_smarthost` sends the SMTP password
to the chosen host. Those launch paths do not check MB_ALERT_SMARTHOST.
`traefik_metrics_url` can target any
address matching its literal URL syntax; the scrape sends no credential.

Before the first tagged release, projects created before monitoring packaging
must refresh the managed host files and render runtime configuration. This
format-1 tightening is accepted because no release or tag exists and main has
no monitoring stack. Guard refusals give an isolated Python command copying the
file from the running CLI. This exception stops at the first tagged release;
subsequent incompatible changes require a versioned project migration.

Only main.ts selects the monitoring transport origin at startup. The ops runtime
receives the client, including the explicit unconfigured state.

The monitoring account now has the monitoring role, restricted by Cerbos to
read on the exact ops resource id metrics. It has no ops report or mutation
permission. Existing ops_reader accounts retain their broader operator role.
This replaces the earlier monitoring ops_reader assignment. Existing projects
must review that assignment and policy change in git before enabling bootstrap.

## Selected binaries and evidence limits

Wave 0 at `76ba5e4` selected `restarts_only`. The exact image-index and
architecture digests, binary paths, health replies, pg_monitor probe and restore
library sets are in `stack/monitoring/pins.json` and `exporter-evidence.md`.
Those two files still hold the measurement of the versions before 0.5.37, until
the probe has run again.

| Native service | Selected version | Health path |
|---|---|---|
| VictoriaMetrics | v1.159.0 | `8428/health` |
| vmalert | v1.159.0 | `8880/health` |
| Alertmanager | v0.35.1 | `9093/-/healthy` |
| node_exporter | v1.13.1 | `9100/metrics` |
| postgres_exporter | v0.18.0 | `9187/metrics` |
| Gatus | v5.37.0 | `8080/health` |

cAdvisor v0.60.6 is probe provenance only. Both docker_only and raw probes
lacked passing evidence for both `/docker/{id}` and systemd scope layouts.
Docker Desktop cannot prove Linux systemd collection. The selected profile
has no cAdvisor, cgroups, host PID or host-root mounts. Container CPU and memory
come only from the host unit's Docker CLI stats (next section). The host
collector reads explicit service labels, start times, bounded image metadata and
those stats, never environments. Its timer
is installed from root-owned wheel copies by `mb host-metrics install`.

Gatus alone has the native scratch health exemption. A successful VM scrape
and `up == 0` alert replace a container health command for that image.
There is no wrapper image or API alert relay. Public API health includes API
version, Git SHA, overall ok, database and cached anfra booleans. It exposes
no anfra version or upstream failure text.
No monitoring port is published. A check outside the VM is still required
for VM death. Phase 9 owns the authenticated laptop metrics proxy.

The project records that check's status page in
`monitoring.external_check_url` in `stack.yml`. The field is
optional, so project format 1 and every existing project stand unchanged. The
schema and api accept the same ASCII rule: lower-case https, a host matching
`[A-Za-z0-9.-]+`, optional port 1 to 65535 and an RFC 3986 path (unreserved,
percent-encoded, sub-delimiters, colon, at sign and slash). No userinfo, query
or fragment is allowed, because `mb ops doctor` prints it. Never use a ping or
heartbeat URL: those carry a credential in the path. `mb build` bakes it into
the api image as `MB_EXTERNAL_CHECK_URL`; the api and the CLI record it and
never fetch it, so the guarded fetcher is not involved. It is not a secret and
stays out of `secrets.yml`; a check whose URL carries a key does not fit this
field. Doctor adds one `external_check` row: `no_evidence` with the field
named in its suggestion when absent, `measured` with the URL when set. The
shared evidence enum stays unchanged. With a URL the row says "recorded, not
verified"; without one its rule states the requirement.
Plain `mb ops doctor` warns and exits 0; `--strict` exits 1 on the absent URL.
Strict also refuses an api missing the row with `ops.external_check_missing`
and suggests an api upgrade. This stops being right when the stack ships its
own off-VM heartbeat, or when a check needs a credential in its URL, which
would need a secret reference instead.

Issue 31 measured the assembled profile on both warehouses on 10-11 November
2026. The [memory evidence](evidence/phase_7_monitoring_memory.md), reviewed at
commit `83d6ba17`, includes idle and scale-1 load frames on arm64,
after 300 seconds of warmup and 900 seconds idle, sampled every 5 seconds.
Working set is cgroup memory minus inactive file cache. Figures below are
decimal MB, rounded to one decimal. Totals sum services at each timestamp
before calculating nearest-rank p95 and maximum, not individual service p95s.

| Service | DuckDB median / p95 / max MB | Postgres median / p95 / max MB |
|---|---|---|
| VictoriaMetrics | 79.6 / 82.3 / 83.2 | 52.9 / 55.3 / 56.3 |
| vmalert | 35.5 / 35.7 / 36.2 | 12.5 / 33.0 / 33.5 |
| Alertmanager | 40.2 / 42.0 / 42.2 | 31.6 / 40.2 / 40.7 |
| node_exporter | 16.5 / 27.9 / 28.7 | 19.1 / 20.2 / 23.9 |
| postgres_exporter | 9.7 / 10.6 / 11.6 | 10.2 / 11.3 / 12.7 |
| Gatus | 48.8 / 49.2 / 49.5 | 9.5 / 9.8 / 10.2 |
| Summed per timestamp | 225.5 / 234.2 / 236.0 | 143.6 / 152.1 / 155.6 |

Both summed maxima are below the earlier 350.0 to 450.0 MB estimate, with no
OOM or restart. Martin approved best-effort measurement with other stacks
running on 10 November 2026. Host pressure figures include other stacks on the
machine and are an upper bound on pressure attributable to the fixture;
service figures come only from the measured project's six cgroups. Shared-host
swap grew, so safe_headroom=false on both backends. The host had about 12.5 GB.
The 8 GB envelope remains unproven until a run on the real VM. These local
fixture cgroups are not how the stack collects container CPU and memory, and
the short run does not prove 31-day retention. Caps remain unchanged.

Stock `pg_monitor` can read SQL activity internally from every database.
The exporter-only `DATA_SOURCE_NAME` is therefore a sensitive credential.
Default collectors export no SQL text; no custom pg_stat_statements query or
SECURITY DEFINER wrapper narrows the role's native power. Keep it confined to
postgres_exporter. Changing collectors or network reach requires a new review.

This mode stops being right when Linux systemd evidence proves both required
cgroup layouts, the project disk differs from the observation mount's disk,
the maximum summed monitoring working set exceeds 450.0 MB or monitors OOM
on the real VM, or the profile needs a reliable in-VM alert for a monitor's
own death.

## Tell monitoring that was never turned on from an outage

Compose always gives the api `VICTORIAMETRICS_URL`, so the setting alone does
not say whether the monitoring profile ever ran. The api reports `missing`, not
`failed`, only when both hold: the monitoring host's name does not resolve, and
no read of `/metrics` was ever audited. VictoriaMetrics scrapes `/metrics` with
its own key and every read is audited, so one row proves it ran here. If that
row cannot be read, the api assumes an outage. A refused connection, a timeout
or a wrong answer is always an outage.

Both states fail the doctor. Only the evidence and the next step differ, so
`mb verify` refuses either one. The Ops screen folds the checks that depend on
monitoring into its row and names each, and never folds one that found a fault.

The doctor also reads `/proc/sys/kernel/core_pattern`, which a container shares
with its host. Without fresh collector evidence, a pattern starting with `|` or
`@` fails `crash_dumps` as a fault. A safe pattern never passes it: passing
still needs the collector's evidence.

Two cases stay imprecise. Monitoring that stops before its first successful
scrape reads as never set up. An ops reader's own `/metrics` read counts as
proof it ran, which errs towards an outage. Once monitoring answers, a host
collector that sends nothing is always a fault, because nothing shows whether
it ever ran.

`mb verify --without-host-inventory` does not enforce the kernel setting, since
a hosted platform's kernel is not the operator's to change. It names the unsafe
value in the check and under `limits`.

This stops being right when audit events expire, because a stack whose
monitoring stopped long ago would then read as never set up.

## Show a new version's first jobs as progress, not as faults

After a deploy, four doctor checks fail until the version's first catalog job
and first chain have passed. The checks stay as they are: they fail in the
report, in `mb ops doctor` and in `mb verify`, so a deploy is never called good
early. The report adds one item, `version_setup`, and the Ops page shows the
checks it names as one row.

The row is calm only while a job of the deployed Git SHA is queued, running or
due within 5 minutes. It is a warning when the newest run of any such job
failed, when a running run's lock is free (its runner is gone), when it has run
for 6 hours, or when nothing started. A failed job tried again is calm while it
runs. A backup or another job that says nothing about the version does not
count. A check that judged a run of this version and failed keeps its own row.
The item ends with the first passed transform or chain on the Git SHA.

`run.error` can quote a value, and an ops reader may not see data. So the item
carries only the error's leading code or exception name and the failed step's
name, which run reports already show. The full error stays in the jobs log.

This stops being right when a version's setup no longer ends with a transform.

## Read container usage through the existing host unit

The host inventory unit runs every 60 seconds. It now also reads Docker CLI
stats for the canonical IDs selected by this project's Compose label, in the
same batches of at most 32 IDs as its inspect calls. A fixed format reads only
ID, CPU percent and memory usage. Service labels pass the existing label check.
Item and output bounds still apply. Each Docker call has a 60 second bound.
The total budget is 240 seconds, with a 250 second systemd timeout, to allow
ordinary host load under the unit's 10% CPU quota and 64 MiB memory cap.
Python checks its total budget between calls, so a call starting at 239.9 seconds
can finish at 299.9 seconds. Systemd is the installed service's hard stop at
250 seconds. The e2e harness allows 330 seconds for the Python process.
The timer runs every 60 seconds and
cannot overlap its oneshot service; activations while it runs do not start
another collector. Slow collection can fail monitoring before a timeout.
At about 60 seconds, runs go back to back and the failed marker written at
collection start is 1 at nearly every scrape, so `mb ops doctor` stays red.
At about 90 seconds, the 30 second scrape interval can leave doctor seeing
evidence older than its 120 second freshness limit.
At about 210 seconds, scrape and evaluation alignment can keep the inventory
older than 120 seconds for the stale alert's two minute hold, even when runs
succeed. The alert evaluates every 30 seconds. These conditions fail loudly.
Failed image, container and stats batches retry each ID separately. Only an
exact daemon "No such image" reply for image inspect, or "No such container"
reply for container inspect and stats, permits that ID's omission.
Other failures keep inventory failed and its
previous timestamp stale, including failed batches with no proven missing ID.
Successful replies must contain exactly the IDs asked
for, with the existing field and label checks. Docker diagnostics remain bounded
and are never logged.
Real Docker replies for missing images and containers use the daemon error
prefix and end with a newline. Untyped inspect returned lowercase
"error: no such object", so collection uses typed container inspect instead.
There is no new image, Docker socket mount or container privilege. cAdvisor
remains unused. The historical restarts_only profile name does not describe
this host unit's additional measurements.

The textfile publishes metrics_book_container_cpu_percent and
metrics_book_container_memory_bytes by service. Docker CPU percent counts
100 percent per core. The usage query divides it by the count of idle
node_cpu_seconds_total series to show a share of the VM. Docker's formatted
memory amount is converted from binary units to bytes; its precision is the
precision Docker prints. A failed or incomplete collection clears the usage
textfile and sets the existing inventory failure metric. It never invents a
zero. The previous inventory timestamp remains stale on failure.

A service can have several containers: `mb sizing` runs one anfra container per
process on a larger host. Each container keeps its own
metrics_book_container_info row. The other series stay one per service, combined
the way the API already reads them: healthy only when every container is, the
latest start time, and summed CPU and memory. So one unhealthy or restarted
process shows, and the restart alert still fires once per service. A container
that has stopped and is not restarting is not listed by Docker, so with several
its absence shows only as one info row fewer.
Restarts of several containers within one collection count as one, and removing
the newest container reads as a restart.

A sample a minute is sufficient for the one-hour usage chart step. The chart
shows sampled utilization, not an hourly average or peak. CPU bursts and
memory peaks between polls, and containers that start and exit between polls,
can be missed. A three-hour step is used for the 31-day CPU and memory charts.

The API already had createMonitoringFetch and createMonitoringClient for
fixed internal monitoring reads, but startup did not wire VICTORIAMETRICS_URL
to them. Usage wires that configured origin through the same guarded fetcher.
It adds only fixed query kinds, with bounded ranges and steps, a five-second
deadline and a one-MiB response cap. The request cannot select an origin or
PromQL. Missing monitoring returns 503. Authorization and audit wrap every
usage read, including invalid input and monitoring failures.

Disk chart history is always 31 daily VictoriaMetrics points. The forecast
comes from the latest passed ops_disk report through the same disk reader
and calculation as the disk endpoint. Its full date is anchored at the
filesystem source observation. Without a passed report the forecast is null.
The usage CLI and the doctor equality check wait for Phase 7 command merges.

The installed `prove_host_usage.py` checks CPU and memory on Linux: compare
the textfile with Docker stats under known single-core and multi-core loads,
check the VM core normalization against node_exporter, and measure memory
including Docker's cache accounting and printed-unit precision. Exercise a
container exit during collection and empty and partial reads. A passing proof
does not cover stale textfiles; the scripts do not exercise that alert.
Martin's run is still owed. Retain its observed values and failures in
`docs/decisions/evidence/host_unit_linux.md`, alongside `prove_host_unit.py`'s
systemd and Yama checks and the installation checklist below. Docker Desktop fixtures
prove parsing and transport only. They do not satisfy this Linux proof or
authorize enabling cAdvisor.

## Restrict monitoring URL hosts

Traefik scrapes allow only traefik, dokploy-traefik, coolify-proxy and
host.docker.internal. This stops being right when a platform's Traefik has
another name; review that name before extending the allowlist.
On Linux, host.docker.internal needs a mapping the project adds itself.
The shipped compose has no mapping and VictoriaMetrics joins only internal
networks. Adding that mapping exposes every host port over plain HTTP.

Slack and webhook URLs require HTTPS and use a local host suffix denylist:
localhost, .local, .internal, .lan, .corp, .home.arpa and .localdomain.
The host.docker.internal exception permits HTTP host receivers and tests.
Hosts use literal DNS characters and an alphabetic final label of at least
two letters. Ports must be 1 to 65535. Whitespace and backslashes are refused.
Both receivers disable redirects so another target cannot bypass these checks.
This catches some operator mistakes. The operator controls these secret URLs;
DNS resolution to an internal address remains outside this check.

## Install the host unit

**`mb host-metrics install` puts the collector in `/opt/metrics-book/host-metrics`
and its units in `/etc/systemd/system`, all root-owned.** The unit runs in the
`docker` group, which is root on the host. The installed collector runs from paths
only root can write. The person installing must also use a root-owned mb command:
running a user-owned mb with sudo has already executed that user's Python code,
including venv `.pth` startup code, before any source check can refuse it.

- The source check recursively checks the package and `sys.prefix` trees for
  root ownership and no group or other write. It walks `sys.executable` and
  `sys.base_prefix`, following symlinks and checking each path component.
  It does not recursively check the base interpreter's library tree: a user-owned
  `os.py` below `sys.base_prefix` is not refused by that path walk.
  The refusal gives the command that installs mb in root-owned paths:
  `sudo env UV_TOOL_DIR=/opt/metrics-book/mb-tool UV_TOOL_BIN_DIR=/opt/metrics-book/bin uv tool install metrics-book==<version>`,
  then `sudo /opt/metrics-book/bin/mb host-metrics install ...`.
- `systemctl`, `docker`, `getent`, `id`, `useradd` and `userdel` are found only in
  `/usr/sbin`, `/usr/bin`, `/sbin` and `/bin`, must be root's alone, and run by
  absolute path with a fixed `PATH`. `/usr/bin/python3` is checked the same way.
- A directory that exists is checked and never changed. Only a directory the run
  made gets an owner and a mode, set on its open descriptor, with no link followed.
- The install prepares everything, then installs the files, then enables. A failure
  removes exactly what the run added, and `details.left` names anything it could
  not. Running it again converges.
- Existing non-root-owned collector or unit files are refused before replacement.
  Rollback restores root-owned files with their ordinary permission bits only;
  it discards setuid, setgid and sticky bits.

The collector's textfiles go to `/var/lib/metrics-book/textfiles/<project>`. Only
that last directory is the monitor's; its parents are root's. It may not sit inside
a project, because a checkout's parents belong to a non-root user who could swap
them and hand any directory to the monitor. Set the non-secret host setting
`MB_TEXTFILES_PATH=/var/lib/metrics-book/textfiles/<project>` on the process that
starts compose. The default remains the checkout path for `mb dev`. Node_exporter
gets only this directory, read-only, with host-path creation disabled. Checks keep
the checkout placeholders empty. They validate a production directory only when
`MB_TEXTFILES_PATH` is in mb's own environment. Dokploy's compose project name may
include hyphens and a generated suffix, such as `metrics-book-demo-a1b2c3`; use
that name for the installer and the directory, even if stack.yml has another name.
Nothing validates this setting at deploy. Compose takes it from its shell,
Dokploy or an uncommitted environment file and accepts arbitrary bind sources.
Whoever supplies it already holds Docker authority, so this adds no privilege.
Collector output outside the checkout does not change governed files.

The install also copies `prove_host_unit.py` and `prove_host_usage.py` from the
wheel. Run them only from `/opt/metrics-book/host-metrics/`; their real Linux
evidence belongs in `docs/decisions/evidence/host_unit_linux.md` and is still owed.

Stops being right when the mb image or a package installs the unit instead.

### Check on the real VM

These are unproved until a real Linux host runs them. The tests use a temporary
root and a fake systemd. A person checks each one on the first install:

- **The install command.** Confirm `uv` resolved through sudo's `secure_path` is
  root-owned, with root-owned parents and no group or other write, before running
  the suggested tool install. A user-owned `uv` would already run as root.
- **Real owners.** `stat -c '%U:%G %a %n'` on every path `--dry-run` lists shows that
  owner and mode, and on `/opt/metrics-book/mb-tool`. A wheel file with group write
  makes `mb` refuse its own package: run the suggested install with umask 022.
- **The account's group.** `useradd --system` creates `metrics-book-monitor`'s group
  on this distribution: `id metrics-book-monitor`. The install takes the group from
  `id -g`, so a different one still works.
- **Each directive with Python and the Docker CLI.** Run `prove_host_unit.py` from
  `/opt/metrics-book/host-metrics`. Watch `SystemCallFilter`,
  `MemoryDenyWriteExecute`, `SystemCallArchitectures`, `RestrictSUIDSGID`,
  `RestrictRealtime`, `ProtectProc=invisible` and `ProcSubset=pid`. If one breaks the
  collector, remove it from the shipped unit in a reviewed change and record why.
  `ProcSubset=pid` hides /proc/sys, so the unit keeps it and passes
  fs.suid_dumpable and kernel.core_pattern in with `LoadCredential=`, which
  systemd reads before the sandbox starts. The unit proof requires both
  families, so a systemd that cannot load them fails it.
- **Socket access.** `systemctl start` writes the inventory with `RestrictAddressFamilies=AF_UNIX`
  and `Group=docker`, and `journalctl -u` shows no permission error on the socket.
- **The node_exporter mount.** Read its actual `/textfiles` mount source with
  `docker inspect <node_exporter-container> --format '{{json .Mounts}}'`.
  Compare it with the installer's `/var/lib/metrics-book/textfiles/<project>` path.
  Confirm `metrics_book_host_inventory_failed` arrives through node_exporter.
  A passing bind check does not prove what compose mounted.
- **`MemoryMax`.** Verify `systemctl show -p MemoryPeak <service>` after the oneshot
  finishes stays below 64M with every container running. Whether `MemoryPeak`
  remains available for a finished oneshot is unverified.
- **`ReadWritePaths` under `ProtectHome`.** The textfile directory is writable to the
  unit, and nothing else is.
- **`disable --now` on an absent unit.** `mb host-metrics remove` passes twice in a
  row. The second run proves that systemctl's answer for a missing unit is treated
  as already removed.
- **Yama and usage.** `prove_host_unit.py` reports `ptrace_scope >= 1`;
  `prove_host_usage.py` checks Docker CPU, core normalization, cache accounting,
  printed units and collection failures. Retain the JSON and observed exclusions
  with the checklist results in `docs/decisions/evidence/host_unit_linux.md`.
