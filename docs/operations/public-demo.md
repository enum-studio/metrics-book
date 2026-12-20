# Run the public demo from an installed wheel

The public demo holds only the ecommerce sample data and that sample's own look on its own VM, so the worst an attack can do is take it down.
The demo does not go live until `docs/decisions/evidence/public_demo_flood.md` exists and records a pass.

The latest recorded 1800-second run, on 24 November, passed the combined
quiet-address share bar at 0.839 and passed storage checks. Five other bars
still failed: query and preview availability, unexpected 5xx responses,
slow connections and container availability. These are measurements of that
revision, not a passing proof for the current source.
A maintainer schedules the owed run alone on the authorized test VM and
records its exact revision and results in [the flood evidence](../decisions/evidence/public_demo_flood.md).
Run it from the core checkout with Node 24 on `PATH`:

```bash
uv run python stack/e2e/demo_flood.py --seconds 1800 --workers 500 --output .metrics_book/state/demo-flood-quiet-rerun.json
```

The run must complete with no transport errors, direct API, proxy and anonymous-page probes at 200, query and preview available with success gaps under 60 seconds, and a combined quiet-address share of at least 50%.
It must also pass every bar in the evidence tool: anonymous probes return only 200 or the measured `demo_busy` 429; no control or unexpected 5xx; clean-key and signed-query probes at 200 with gaps under 60 seconds; healthy containers without restart or OOM; complete diagnostics; page and query latency samples; no paid search; no client-address series labels; closed slow connections; a 30-minute storage fit with at least ten samples and execution-row growth, a slope under 1 MiB per minute and peak result tables under 512 MiB; and recovery under 60 seconds.
The tool starts its own local stack; no tool floods a deployed origin yet.
Never run a flood through Cloudflare because its terms and rate limits make that a different test.
The demo does not go live until the evidence file records a pass.

## Size the browsing allowance

The API defaults to 120 ordinary requests and 180 queries per client address
per minute. One Goals load of the sample plan takes 43 queries, so 180 leaves
room for four. To size an isolated demo for a measured browsing workload, set
`MB_DEMO_REQUESTS_PER_MINUTE` (1 to 600) and `MB_DEMO_QUERIES_PER_MINUTE`
(1 to 300) on its API service. Recreate the API and measure a complete visit
including comparisons, filters and drill-downs. Invalid limits refuse startup.
The credential attempt ceiling stays at or below 120 per minute. CSV limits,
concurrent reads, request deadlines, disk protection and audit still apply.
The api refuses anonymous data work while the free share of its disk is under 15%.
A demo on a large disk shared with other work may set `MB_DEMO_MIN_FREE_DISK_PERCENT` from 5 to 50 instead; pick a floor that still leaves at least 5 GB free, the anonymous audit, query evidence and result tables the flood run measured.
An isolated demo may set `MB_DEMO_PAGE_READS` from 1 to 3 (default 2).
This sets the per-address body-reader ceiling and tells each anonymous tab
how many Page queries to send concurrently. All visitors share the four
execution slots and 16 body readers, and one address holds at most three
slots.
A public deployment must qualify its configured rates under the flood run.

## Make the project on the demo VM

These are operator steps for the `metrics-book-demo` project in its own repository.
Push it through a reviewed pull request; Dokploy deploys from that repository's `main`.
Martin runs every Dokploy step. No agent deploys or holds a production write credential.
Use a reviewed core checkout and its pinned toolchain; no release images are assumed available.
Use a new external directory for `DEMO_WORK`, outside every git checkout, and a shell with no inherited `MB_*` settings or saved Metrics Book login.
Keep all credentials outside the project and never display their contents in an agent session.
In the core checkout, build the wheel and install it into its own environment:

```bash
CORE_CHECKOUT=/srv/metrics-book
DEMO_WORK=/var/lib/metrics-book-demo-candidate
DEMO_PROJECT="mb_p10_19_demo_$(date +%s)"
install -d -m 0700 "$DEMO_WORK"
cd "$CORE_CHECKOUT"
uv build --package metrics-book --wheel --out-dir "$DEMO_WORK/dist"
uv venv "$DEMO_WORK/venv"
uv pip install --python "$DEMO_WORK/venv/bin/python" "$DEMO_WORK"/dist/*.whl
"$DEMO_WORK/venv/bin/mb" --version --json
```

Keep the core checkout path in `CORE_CHECKOUT`.
Do not use `release_dry_run.py` for the demo because its `ghcr.io` tags look like signed releases.
Until real releases exist, `mb build --core` builds local core images and the four project images:

```bash
cd "$DEMO_WORK"
"$DEMO_WORK/venv/bin/mb" init "$DEMO_WORK/metrics-book-demo" --name metrics_book_demo --json
cd "$DEMO_WORK/metrics-book-demo"
"$DEMO_WORK/venv/bin/mb" templates install ecommerce --json
"$DEMO_WORK/venv/bin/mb" templates look ecommerce --json
```

In `stack.yml`, remove the entire `search` mapping and set `secrets.provider: env`.
The anonymous check refuses a paid search provider and any secret file under `secrets/` except the empty marker from init.
It also refuses every project key declaration in `secrets.yml`, regardless of its name.
Leave that manifest empty and leave the template's files and its look unchanged.
The check compares the pages, blocks, goals, actions, records, connections and alerts too.
In `shell.yml` it allows your own default period and comparison and nothing else.
Leave `labels.yml`, `access/domains.yml` and `access/policy_tags.yml` as the install wrote them, and add no `conventions.yml`, `syncs.yml` or `access/apps.yml`.
The check takes the look the installed template ships, byte for byte, or the default brand, and nothing between the two.
Create `access/anonymous.yml` with exactly:

```yaml
version: 1
roles: [viewer]
```

Commit the project, check it and build its four images using the installed wheel and the reviewed core checkout:

```bash
git add .
git commit -m "Open the sample demo"
"$DEMO_WORK/venv/bin/mb" check --json
"$DEMO_WORK/venv/bin/mb" build --core "$CORE_CHECKOUT" --json
"$DEMO_WORK/venv/bin/mb" secrets provision --host-env "$DEMO_WORK/demo.env" --compose-override "$DEMO_WORK/demo.override.yml" --json
install -d -m 0700 "$DEMO_WORK/backups"
sudo chown 1001 "$DEMO_WORK/backups"
```

Expect each command to exit 0. This keeps core image tags local and does not publish them.
Copy the four `images` entries from the build result into the external `demo.env`: `MB_API_IMAGE`, `MB_JOBS_IMAGE`, `MB_ANFRA_IMAGE` and `MB_CERBOS_IMAGE`.
Append these non-secret settings, using a free local port for both port references:

```text
ALLOW_ANONYMOUS_ACCESS=1
PUBLIC_BASE_URL=http://127.0.0.1:<port>
MB_API_PORT=<port>
TRUSTED_PROXIES=127.0.0.1/32
BACKUP_PATH=<DEMO_WORK>/backups
```

`mb secrets provision` writes the role passwords, the three restore database URLs
and a missing backup age pair for the env provider. Install age before running it.
The external mode-0600 host file holds `BACKUP_AGE_IDENTITY` for restore alone
and `JOBS_BACKUP_AGE_RECIPIENT`, mapped to `BACKUP_AGE_RECIPIENT` for jobs.
No identity is displayed or written to a separate key file. A re-run keeps the
pair. If only half is present, restore both entries from secure storage and retry.
After provisioning creates the pair, copy `BACKUP_AGE_IDENTITY` from the host
file to an offline recovery store; without it, offsite backups cannot be decrypted.
The restore service must be healthy before proceeding.

The local proof uses a unique Compose name derived from its worktree and fresh volumes.
The live Dokploy project always uses the separate production name `metrics_book_demo`; never use `mb_p10_19` for the live demo.
Check that the chosen name has no existing volumes before starting:

```bash
docker volume ls --filter "label=com.docker.compose.project=$DEMO_PROJECT"
docker compose -p "$DEMO_PROJECT" --env-file "$DEMO_WORK/demo.env" -f compose.yml -f "$DEMO_WORK/demo.override.yml" up -d --wait
```

The demo is never sized from its host: it names no `mb sizing` file, so jobs and anfra keep the limits that fit an 8 GiB VM, 2560m and 2048m with 2 CPUs each, whatever else shares the machine.
Do not set `MB_JOBS_MEMORY` or `MB_ANFRA_MEMORY` for it either.

## Enroll previews and run the data chain

The ecommerce template declares `report_preview` with its read-only role.
`REPORT_PREVIEW_PRIVATE_JWK` is an optional core secret for jobs only, not a project key declaration.
Set `DEMO_ORIGIN` to the configured `PUBLIC_BASE_URL`, configure the operator's sign-in provider and stage the first admin using the [local bootstrap procedure](../../apps/docs/src/content/docs/deploy/vm.md#step-8).
That procedure requires the operator's trusted `MIGRATOR_DATABASE_URL` launch environment.
Agents neither receive that environment nor run production bootstrap.
The operator signs in and grants one hour of access administration to enroll the key:

```bash
"$DEMO_WORK/venv/bin/mb" login --url "$DEMO_ORIGIN" --web --json
"$DEMO_WORK/venv/bin/mb" login --scopes access:write --url "$DEMO_ORIGIN" --web --json
"$DEMO_WORK/venv/bin/mb" sa keygen report_preview --private-key-file "$DEMO_WORK/report-preview.jwk" --url "$DEMO_ORIGIN" --json
```

The operator transfers that generated private JWK to `REPORT_PREVIEW_PRIVATE_JWK` in the external `demo.env`, without displaying it to an agent.
Add `REPORT_PREVIEW_PRIVATE_JWK: ${REPORT_PREVIEW_PRIVATE_JWK}` to the jobs environment in `demo.override.yml` only.
Keep the file private and outside git; no value belongs in this runbook.
Remove the temporary key file, then end the write session:

```bash
rm "$DEMO_WORK/report-preview.jwk"
"$DEMO_WORK/venv/bin/mb" logout --url "$DEMO_ORIGIN"
```

The headless test inserts the generated public key directly into the disposable database instead of signing in with a bootstrap admin and running `mb sa keygen`.
That enrollment path remains unproven and needs an operator check before go-live.
Recreate jobs, then run the chain with the wrapper that loads its secrets:

```bash
docker compose -p "$DEMO_PROJECT" --env-file "$DEMO_WORK/demo.env" -f compose.yml -f "$DEMO_WORK/demo.override.yml" up -d --wait jobs
docker compose -p "$DEMO_PROJECT" --env-file "$DEMO_WORK/demo.env" -f compose.yml -f "$DEMO_WORK/demo.override.yml" exec jobs with_secrets.sh jobs -- mbr run chain --trigger deploy
"$DEMO_WORK/venv/bin/mb" metric list --url "$DEMO_ORIGIN" --json
"$DEMO_WORK/venv/bin/mb" secrets list --json
```

Expect exit 0 and neither `OPENAI_API_KEY` nor `GEMINI_API_KEY` to apply.
Using a clean browser or HTTP client with no credential, verify `/` shows the sample shop's look and `/brand/palette.css` matches the bytes the wheel makes of that look, `/api/v1/me` returns `kind: "anonymous"`, and `/api/mcp` answers JSON-RPC `tools/list`.
POST `/api/v1/query` for `ecommerce_sales` with `explore { measures { total_net_sales_excl_vat } filters { dim_ecommerce_high_level__dates.calendar_date | month() == @2026-09-01 } }` and expect a nonempty result.
GET `/api/v1/pages/management/overview/preview?theme=dark` must answer 200 with `Content-Type: image/png` and PNG bytes.
GET `/api/v1/admin/people`, GET `/api/v1/ops/metrics`, POST `/api/v1/admin/access/changes`, and a request with a bad bearer token must each be refused.
POST `/api/auth/oauth2/register` must answer 404, so anonymous callers cannot register MCP clients.
Set `ALLOW_ANONYMOUS_ACCESS=0`, recreate api with `up -d --wait --force-recreate api`, and verify unauthenticated `/api/v1/me` answers 401 and POST `/api/auth/oauth2/register` is not 404.
Restore the flag and recreate api before opening the demo.
`stack/e2e/test_demo_project.py` also appends one byte to a semantic file and requires `mb build` to refuse it, then restores the file.

## Put the demo behind Dokploy and Cloudflare

Use a Compose application on the demo's own server, following [deploy/dokploy-coolify.md](../../apps/docs/src/content/docs/deploy/dokploy-coolify.md).
The live application uses the production Compose name `metrics_book_demo`; the local proof's `mb_p10_19_demo_<timestamp>` name is never used live.
Set its custom command to `docker compose -p metrics_book_demo -f compose.yml -f ../files/demo.override.yml up -d --wait`.
Mount the external override as a file at `../files/demo.override.yml`; the operator enters the env file's text in Dokploy's Environment tab.
Set `BACKUP_PATH=../files/backups`, with that directory private to uid 1001, and `PUBLIC_BASE_URL=https://demo.metricsbook.io`.
Attach Traefik to api's edge network and route to its internal port 3000.
Keep the Dokploy panel off the public internet on the demo's address; administer it through a private network or SSH tunnel.

Martin builds the live images from a fresh clone of the `metrics-book-demo` repository's `main`, after its reviewed pull request has merged.
Use the reviewed core checkout and the installed wheel, then record the exact project SHA and all four image tags in the Dokploy Environment tab:

```bash
LIVE_PROJECT=/var/lib/metrics-book-demo-live
git clone <metrics-book-demo-repository> "$LIVE_PROJECT"
git -C "$LIVE_PROJECT" switch main
LIVE_SHA=$(git -C "$LIVE_PROJECT" rev-parse HEAD)
cd "$LIVE_PROJECT"
"$DEMO_WORK/venv/bin/mb" build --core "$CORE_CHECKOUT" --json
```

Record `LIVE_SHA` and the `MB_API_IMAGE`, `MB_JOBS_IMAGE`, `MB_ANFRA_IMAGE` and `MB_CERBOS_IMAGE` values from that build result in the Environment tab.
Never deploy tags built from the local proof checkout or reuse its preview key.
Martin runs every live build, enrollment, Dokploy, firewall, Cloudflare and rollback step; no agent deploys or holds a write credential.

After the fresh-volume deployment is healthy, Martin enrolls a new preview key on the live origin.
The first admin is bootstrapped using the local bootstrap procedure above, then signs in and grants the one-hour `access:write` scope.
Use the installed wheel against `https://demo.metricsbook.io` and keep the private-key file outside the project:

```bash
DEMO_ORIGIN=https://demo.metricsbook.io
"$DEMO_WORK/venv/bin/mb" login --url "$DEMO_ORIGIN" --web --json
"$DEMO_WORK/venv/bin/mb" login --scopes access:write --url "$DEMO_ORIGIN" --web --json
"$DEMO_WORK/venv/bin/mb" sa keygen report_preview --private-key-file "$DEMO_WORK/report-preview-live.jwk" --url "$DEMO_ORIGIN" --json
```

Martin enters the generated private JWK as `REPORT_PREVIEW_PRIVATE_JWK` in the Dokploy Environment tab and adds the name to the jobs-only override.
He removes the key file, then ends the write session:

```bash
rm "$DEMO_WORK/report-preview-live.jwk"
"$DEMO_WORK/venv/bin/mb" logout --url "$DEMO_ORIGIN"
```

Never reuse the disposable proof's preview key for the live demo.

1. In Cloudflare DNS, create the demo record pointing to this server and enable the proxied cloud.
2. Install an origin certificate for that hostname in Traefik and select [Full (strict)](https://developers.cloudflare.com/ssl/origin-configuration/ssl-modes/full-strict/).
3. Cache static CSS, JavaScript, fonts and icons using [Cloudflare's static caching](https://developers.cloudflare.com/cache/get-started/). Bypass `/api/`, sign-in, HTML and responses carrying cookies.
4. Restrict origin HTTP and HTTPS to [Cloudflare's published IPv4 and IPv6 ranges](https://www.cloudflare.com/ips/). Refresh both lists when Cloudflare changes them.

Docker-published traffic bypasses ufw, so put the ingress rule in [`DOCKER-USER`](https://docs.docker.com/engine/network/firewall-iptables/), before its final RETURN.
For the public interface only, allow ESTABLISHED,RELATED traffic, allow new TCP traffic to the origin's original destination ports 80/443 from those ranges, then drop all remaining forwarded inbound traffic.
Use conntrack's `--ctorigdstport`, since DNAT has already changed the destination port.
Apply equivalent IPv6 rules or disable public IPv6 and omit AAAA records.
Keep api loopback-only outside the proxy network; restrict host INPUT too if Traefik uses host networking.
Persist the reviewed rules in a root-owned systemd oneshot with `After=docker.service` and `PartOf=docker.service`, enabled at boot and reapplied after Docker starts.
Verify the rules after reboot and from outside Cloudflare: direct-origin requests must fail while the proxied hostname works.

Set Traefik's [`forwardedHeaders.trustedIPs`](https://doc.traefik.io/traefik/reference/install-configuration/entrypoints/#forwarded-headers) on its public entrypoints to only the same Cloudflare ranges; leave insecure trust disabled.
Set api's `TRUSTED_PROXIES` to Traefik's actual peer address or narrow network, never all addresses.
Otherwise every visitor counts as one address and per-address allowances collapse.
Check from two independent networks: exhaust one address's allowance, confirm it gets 429 with `Retry-After`, and confirm the other still succeeds.
Do not spoof forwarding headers as a substitute for this check.

## Upgrade, withdraw and clean up

Make the project again from the new core's wheel and template on fresh volumes.
The byte check refuses edited template files, and an old volume can retain old rows.
Use a distinct Compose project name and port for the candidate; keep the old stack up until the candidate answers the anonymous query and PNG checks.
Only then switch the proxy to it.
For rollback, turn DNS off by removing the demo record in Cloudflare; do not switch to DNS-only, which exposes the origin.
Leave the stack as it is for inspection.

For a disposable local proof, run the same Compose prefix with `down`, without `-v`.
Remove only its four project image tags and the two local `metrics-book-{api,jobs}:<core checkout tag>` tags with `docker image rm`.
List retained demo volumes with `docker volume ls --filter "label=com.docker.compose.project=$DEMO_PROJECT"` and record them under LEFTOVERS.
Never remove a volume by script.
