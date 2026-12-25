# stack

How the stack runs: `compose.yml` and everything the containers start
from. `stack/compose.yml` is the definition every project's `compose.yml`
is generated from, so a mistake here ships to every deployment.

Security: `docs/security/threat_model.md`. Every change to compose, a
Dockerfile or `postgres/` is a sensitive path and gets the security review
in `docs/security/agents.md`, rule 3.

## What is here

- `compose.yml`: the services `api`, `postgres`, `restore_sandbox`, `anfra`,
  `cerbos`, `serve_init`, `jobs` and `restore`, their networks
  and volumes.
- `compose.warehouse_gateway.yml`: the optional relay and gateway, their internal networks,
  anfra's proxy environment.
- `postgres/init/`: the server's first-start scripts, which create the roles
  and the `metrics_book` and `warehouse` databases.
- `postgres/sandbox/`: the first-start script of `restore_sandbox`, the capped
  server the monthly restore test runs on, alone with `restore` on its network.
- `cerbos/`: Cerbos's own config. Policies live in a project's `access/`.
- `runner/`: the jobs image and `mbr` (its own `AGENTS.md`).
- `project/`: the Dockerfiles `mb build` layers a project's files onto.
- `tests/`: the compose security tests.
- `monitoring/`: six native monitors, runtime renderer and the root-owned host
  unit installed by `mb host-metrics`, with its own `AGENTS.md`. Offsite backups
  use the operator's host timer in `docs/operations/backup-offsite.md`.

## Networks

| Network             | Internal | Who                                                   |
| ------------------- | -------- | ----------------------------------------------------- |
| `edge`              | no       | the proxy and `api`                                   |
| `egress`            | no       | `jobs`, to reach sources, embedding providers and reviewed sync destinations; the warehouse overlay also adds `warehouse_gateway` |
| `app`               | yes      | `api`, `cerbos`, `postgres`                           |
| `warehouse_relay` | yes | `anfra`, `warehouse_relay`; overlay only |
| `warehouse_gateway` | yes | `warehouse_relay`, `warehouse_gateway`; overlay only |
| `warehouse`         | yes      | `anfra`, `postgres` only |
| `query`             | yes      | `api`, `anfra`                                        |
| `report_preview`    | yes      | `api`, `jobs`, for the existing authenticated renderer only |
| `warehouse`         | yes      | `anfra`, `postgres`                                  |
| `data`              | yes      | `jobs`, `restore`, `serve_init`, `postgres`           |
| `restore_sandbox`   | yes      | `restore`, `restore_sandbox` only                     |
| `monitoring`        | yes      | `api` and the six monitoring containers               |
| `monitoring_ingest` | yes      | `jobs`, `victoriametrics`, `gatus` only               |
| `monitoring_egress` | no       | `alertmanager` only, for native receivers             |

`anfra`, `cerbos` and `postgres` are on neither `edge` nor `egress`, so they
have no direct route out. Only `api` publishes a port.

The optional gateway overlay relays only CONNECT to port 443 on hosts in
`anfra_config/gateway/outbound_hosts.json`. It rereads that file for each connection,
refuses non-public DNS answers even when listed, and dials the checked address.
Only canal-query receives the proxy variables. The gateway holds no secret.
`compose.warehouse_gateway.yml` adds the services and networks only for a
warehouse that needs them. `mb build` prints its COMPOSE_FILE value, and
`mb dev` includes the file at every stage, including monitoring. The dev subnet
uses the checkout's .176/28 and .192/28; restore_sandbox uses .160/28. The base
stack keeps its original networks.

The gateway uses the pinned Python slim image and one read-only script bind,
with no project image or /project mount. It mounts only the read-only `gateway`
subdirectory of anfra_config. Directory mounting preserves atomic list replacement
without exposing sibling manifests or catalogs.
Its listener binds only the gateway network alias, never the egress interface.
Health connects to that alias and closes without a request; this emits no log.

Anfra serve exposes every command according to `anfra serve --help`.
The reviewer measured unauthenticated core.show, core.validate and core.ingest.
Reaching those commands bypasses Cerbos and audit_event, violating rules 4 and 5.
In anfra 0.22, canal query uses a private Unix socket with no TCP listener.
The gateway and anfra share no network. This boundary holds on any kernel.
Anfra and warehouse_relay share one internal network; warehouse_relay and the
gateway share another. The relay has no egress, warehouse or data network.
It runs pinned socat with a fixed destination, no credential and no mounts.
Its 32 children sit above the gateway's 16-tunnel cap. Direct clients get coded
refusals; canal-query reduces a refusal to "...: Forbidden" (422 query_failed).
Two routes remain, each needing a bug reachable by bytes: the relay's forwarding,
from the gateway or any listed host; and canal-query's proxy, HTTP or TLS client,
from a compromised gateway. Both the relay and gateway copy tunnel bytes unchanged.
Gateway code execution alone cannot connect to anfra's API listener.
Landlock was removed after the reviewer demonstrated MSG_FASTOPEN bypassing it.
Upstream fixes this in 33cb713db016; MPTCP is outside its TCP rules by design
in 854277e2cc8c. No special kernel or Landlock ABI is required.
The gateway does not authorize peer addresses; the relay changes the peer address
without changing its allowlist, DNS checks or checked-address dial.
Under code execution its in-process allowlist is lost. It can reach egress hosts
and jobs' egress interface, carrying what it sees, including account and user names
and opaque TLS bytes. Its listener binds only the internal gateway interface.
mb check compares the whole overlay and the script's bytes with shipped assets.
There is no gateway-to-anfra exception.

## Volumes

| Volume | Mounted by |
|---|---|
| `pgdata` | `postgres` |
| `restore_pgdata` | `restore_sandbox` writes, `restore` measures it read-only |
| `build` | `jobs` only, at `/data/build`; holds `build.duckdb` and, by default, the DuckLake (`LAKE_URI`, `file:///data/build/lake`) |
| `marts` | `jobs` and `serve_init` write as uid 1001, `anfra` reads; at `/data/marts`, mode 2750, so no step writes it |
| `anfra_config` | disk: `jobs` and `serve_init` write as uid 1001, `anfra` reads the volume; the optional `warehouse_gateway` reads only its `gateway` subdirectory; manifest, DuckDB catalogs and empty typed views before a first publish, so no step may write it (`docs/operations/serving-state.md`) |
| `anfra_scratch` | `anfra` only, at `/data/anfra_scratch`; what its large queries spill, a folder for each process; a start clears those of dead ones (`docs/decisions/serve_storage.md`) |

On Postgres, `serve_init` writes the data-source file with the warehouse reader's
login. It has no warehouse owner login. Jobs uses its owner login once at
worker startup to create missing unpublished typed marts views and reader
grants. It locks and rechecks published history, never replaces existing views,
and logs `serving_bootstrap_failed` without stopping jobs on failure. Catalog
jobs only read the served identity in a read-only transaction.
The jobs schedule observer reports a lost
DuckDB catalog through `metrics_book_serving_catalog_missing`; the alert fires
after two minutes and clears after recovery. API totals can be null or zero
while the catalog has no data.

Only `jobs` mounts the volume the lake lives in, so no file a step wrote there
reaches anfra's mount; `stack/tests/compose_security_test.py` proves it, with the
defaults of `LAKE_URI`, `LAKE_CATALOG_MAX_BYTES` (1 GiB) and
`BUILD_DISK_FLOOR_BYTES` (2 GiB). Publish copies the lake's files into `marts`.

No volume is mounted by both `api` and `jobs`. Containers share nothing but
Postgres, HTTP APIs and the marts store, and code reaches each through a
URI from the environment (`MARTS_URI`, `ANFRA_URL`, `CERBOS_URL`,
`DATABASE_URL`), never a path it knows.

## Hardening, on every service

- `security_opt: [no-new-privileges:true]` and `cap_drop: [ALL]`.
  `postgres` adds back `CHOWN`, `DAC_OVERRIDE`, `FOWNER`, `SETGID` and `SETUID`
  for startup, and `KILL` so root init can forward signals after the uid
  change. It reaches only processes in that container's PID namespace.
  Init stays uid 0 for the container's life. Init, the health check and default
  docker exec processes hold all six capabilities. The postgres user holds none.
  `jobs` starts with CHOWN, SETUID, SETGID, KILL and SETPCAP, enters uid 1001 and
  drops CHOWN, SETPCAP and the bounding set before running project code. Steps use
  uid 1000 with no capabilities. Backups are private to uid 1001.
  `serve_init` upgrades the pinned marts root first with CHOWN, SETUID, SETGID
  and SETPCAP, then enters uid 1001 with every capability set empty.
  Preview rendering retains uid/gid 1002; core sync children reserve 1003:1003
  with no groups/capabilities, checked non-dumpability and private 0700 dlt state.
  An action's sender is 1005:1005 with the same checks and no state, its handler
  1004:1004; both belong to the action lane alone. The child that fetches an app's
  feed is 1006:1006, for the feeds worker alone.
  Lane cleanup uses only unprivileged uid-scoped reapers, including the build
  lane's renderer reaper. Never broadcast as uid 1001 or restart the shared
  container for one lane's failure. Keep locks until quiescence and the peers alive.
  `restore` runs as `1001:1000` with no capabilities, reads them read-only and
  takes no project code.
- `read_only: true`, with tmpfs where a process writes. `postgres` is the
  one writable root.
- A non-root user wherever the image allows it.
- Memory and CPU limits sized for an 8 GB VM, and a health check.
- `restart: unless-stopped`, except the one-shot `serve_init`.
- No Docker socket, anywhere.
- Images built by `mb build` come from `MB_API_IMAGE`, `MB_JOBS_IMAGE`,
  `MB_ANFRA_IMAGE` and `MB_CERBOS_IMAGE`, with no defaults. Every other
  image is pinned by digest.
- No secret is ever written in `compose.yml`. Each container's entrypoint
  gets its own secrets from the provider at start.
  The 11 bootstrap password names belong to `postgres` alone. Extra env mappings
  go in the operator's second external names-only override, loaded last.

A new container gets all of the above and only the networks it needs
(`docs/security/agents.md`, rule 4).

Syncs add no network, row-bearing API control path or destination credential in
API. The existing `report_preview` connection keeps its renderer-only credential
and route controls. API/Cerbos/audit issues Postgres grants before isolated sync
reads/sends; `Warehouse` uses a dedicated export reader or read-only file ACLs.
Provisioned sync roles remain inert until operator setup. Issue 16 owns private
state mounts, image/credential wiring and activation; issue 17 owns full integration
proof. Neither design approval nor these standing rules enable a real recipient.

Gatus alone uses the reviewed native scratch health exemption: a successful
VictoriaMetrics scrape and an up alert replace its container health command.
API /health includes API version/SHA and database/cached anfra booleans, never
anfra version or upstream failure text. Keep the exact expectations reviewed.
Existing Postgres volumes need the operator prerequisites in
`docs/decisions/ops.md`; first-start scripts do not rerun on restart.

## Check

```bash
MB_API_IMAGE=x MB_JOBS_IMAGE=x MB_ANFRA_IMAGE=x MB_CERBOS_IMAGE=x \
  docker compose -f stack/compose.yml config -q
uv run pytest stack/tests -q
```

`stack/tests/compose_security_test.py` fails if a port other than the
api's is published, an internal network opens, a container loses its
hardening, the Docker socket is mounted, `api` and `jobs` share a volume,
or an image is not pinned. It is never loosened to make a change pass.
