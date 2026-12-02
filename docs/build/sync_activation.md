# Deploy syncs behind reviewed grants

Sync delivery stays disabled until the deployment owner has checked its
definition, ownership, API review proof, monitoring, adapter contract and
least-privilege database roles. Build the jobs image first. The API build uses
that image's parsed project tree to write `catalog/syncs.json`; both images
must carry the deployed project's SHA and the same definition digest.
The unreleased semantic digest now covers only the jobs image's shared allow-list.
Existing development projects change digest once with this core update.
Rebuild both images and obtain fresh sync review evidence before enabling delivery.
Before either lane claims work, sync startup installs DuckDB's published-input
ACL as the store owner. Published mart files give uid 1003 read access; build
group membership and access to unpublished inputs remain unavailable.

The project owner's pull request must contain the `syncs.yml`, `jobs/` and
`pipelines/` changes. The deployment operator records `SYNC_ACTIVATION_SHA`
outside the project tree in host or deployment configuration. It must be an
earlier commit on the deployment branch's first-parent history. It identifies
the reviewed activation point; it is not the current deployment SHA. The
verifier checks the protected pull request, its approvals, required checks and
the exact deployed SHA. Missing, expired or mismatched evidence leaves grants
unavailable. Branch protection must require up-to-date heads
(`required_status_checks.strict: true`).
An unverified review at startup leaves the API available and sync admission
disabled. Authorized sync requests return `sync.review_unverified`; review
readiness remains false. Restart after correcting and verifying the deployment.

Use one dedicated GitHub machine account per verifier. Give its fine-grained
token access to the single repository with read access to Administration,
Contents and Pull requests. Declare only the token name in the API secret
manifest. The token is API-only; jobs receive no GitHub token. Keep production
destinations disabled until the project data owner reviews each recipient and
the release gate approves the adapter.

On the deployment host, configure `MB_SYNC_API_ORIGIN` and
`MB_SYNC_JOBS_CONTAINER` outside git for the operator's `mb` process. Compose
passes the same API origin to jobs as `SYNC_API_ORIGIN`; the container value
names the jobs container. `mb sync status NAME` first asks that API origin for
its normal audited, Cerbos-authorized status. Only an allowed answer starts a
fixed `docker exec` through the image's identity and secrets entrypoint. Its
root bootstrap enters worker uid 1001 before loading provider credentials.
The observer reads database run facts as uid 1001, then launches only the
bounded `protection observe` operation as uid/gid 1003 with `--clear-groups`
and a cleared environment containing only PATH and the telemetry-off setting.
No uid 1003 observer receives DATABASE_URL, destination tokens, GATUS_TOKEN or
VICTORIAMETRICS_PASSWORD. The exec accepts one catalogued sync name, forwards
no host environment, and returns counts and state flags only. The internal
eight-second alarm starts after the root bootstrap and `with_secrets.sh`,
bounding the lane lock to eight seconds. With quick startup this finishes
within the client's ten-second deadline; a slow secrets login is cut off by
the client. Output is limited to 4 KiB. It has no HTTP client or API route.
The host `mb` user already has Docker access, so this local observation trusts
that operator and the Docker daemon. Without both settings, status keeps the
remote `observed: false` response.

Admission probe evidence, 2026-11-16: the real Postgres/Cerbos service tests
reported 15.0 ms with NOTIFY, 241.1 ms after losing NOTIFY, 249.5 ms while the
listener was being recovered, and 15.9 ms after recovery. Two busy event-loop
workers reported 14.3 ms for the admitted request while a second request was
refused as busy. A Cerbos relay delayed by 1,500 ms produced no grant; the
request was still unresolved at 2,614 ms and the test confirmed no late grant.
These probes ran on a quiet M-series Mac, not the deploy target. They exercise
the sync service in the test process with real Postgres and Cerbos containers;
the production image was measured separately below.

Production API image evidence, corrected 2026-11-17, on an M-series Mac,
not the deploy target: the built API's production main ran at 536,870,912
bytes and one CPU. Admission took 51.9 ms with NOTIFY, 136.5 ms after confirmed
LISTEN termination, and 23.2 ms beside two busy CPU workers inside the same
container. The probe asserted successful termination, no listener before
admission, and a new listener PID afterward. Recovery uses the 250 ms scan.
A real Cerbos relay delayed by 1,500 ms produced a refusal after 1,017.2 ms;
no grant appeared during the additional 1,700 ms check. The probe used real
Postgres and Cerbos, the built catalogs, and the verifier's test transport to
a synthetic HTTPS review host. The earlier run was scheduled for a quiet Mac;
other stacks on the machine were active during this corrected run, so these
numbers are indicative. Issue 17 owns the combined stack proof.

No-sync projects leave sync activation unset. Their generated runtime and
credential scopes continue through the existing paths. Real adapters and
recipients remain disabled until the project decision and final release gate.
