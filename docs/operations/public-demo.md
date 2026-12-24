# Run the public demo from a released wheel

The public demo holds only the ecommerce sample data with the default brand, so the worst an attack can do is take it down.
It runs the latest released core: every release ends with one command that starts a fresh stack from that release's wheel and switches the edge to it ([Deploy a release](#deploy-a-release)).
The flood evidence below is still owed, and the demo does not yet have the hardened edge in [Harden the edge](#harden-the-edge); both are open go-live work.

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
Until the evidence file records a pass, the demo is not qualified for heavy traffic.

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

## How the demo runs

`stack/dev/demo.sh` runs on the demo's Docker host as a user in the docker group, from any core checkout that has it.
The host needs Docker, git, a Caddy container with host networking in front of the api, and a tools image with Python 3.13, uv, git and the docker CLI: the test image built from `stack/dev/test.Dockerfile` is one.
Every `mb` command runs in a throwaway container of that image on the host's Docker. Only `mb dev run`, which starts a chain, reaches into the stack's own containers, as it does on any dev stack.

Each stack lives in its own folder under `DEMO_ROOT` (default `/srv/demo`), named for its version and start time, and holds:

- `venv/`: `metrics-book==<version>` from PyPI, so the stack runs the released core images from `ghcr.io/enum-studio`.
- `project/`: `mb init` with `--code-owner`, then `mb templates install ecommerce`, opened exactly as the `anonymous_access` check allows. `stack.yml` loses its `search` mapping and runs the chain daily, `access/anonymous.yml` names the viewer role, and `.env.local` sets `ALLOW_ANONYMOUS_ACCESS=1`. Every template file stays as shipped.
- `demo.override.json`: compose settings layered over `mb dev up`'s overlay. Dev sign-in off, `PUBLIC_BASE_URL` set to the public origin, `TRUSTED_PROXIES` set to the edge network's gateway (the address Caddy's connections arrive from through the published loopback port), the browsing allowance, the 8% free disk floor, and CPU caps for api (2) and anfra (4).
- `stack.env` (version and port), `deploy.log` (one JSON line per stage) and the `Caddyfile` it serves.

The chain runs once when the stack starts and then daily at 00:30 UTC (`schedules` in `stack.yml`).
The sample regenerates its history up to yesterday in UTC on every load, so the numbers reach yesterday and the freshness chip reads current.
A page counts an input as behind after 36 hours without a load, so one missed run still reads as fresh.
The api refuses anonymous requests with `demo_disk_low` while the host's free disk is under its floor.
The demo sets that floor to 8% (`MB_DEMO_MIN_FREE_DISK_PERCENT`), not the default 15%, because it shares a large disk with test runs whose Docker grows and shrinks by tens of gigabytes.
When visitors see "Demo temporarily busy", check `df`, and let `stack/dev/test-vm.sh clean` free test objects.
`DEMO_ROOT/live` names the folder the edge serves.

## The Orders app

The sample may hold one app that a visitor opens as a guest, where they draft orders and send them to a pretend supplier
([why](../decisions/auth.md#give-a-visitor-of-the-demo-an-id-of-their-own-in-an-app)).
`stack/dev/demo.sh` does not start it yet, so the live demo has none. It needs:

- `add_demo_app` of `metrics_book.demo_app` on the project, after the sample is installed.
- A value for `CONNECTION__APP_STARTER__SIGNING_KEY`, which that writes in `secrets.yml`. The jobs
  service has it, and the app has the same one as `METRICS_BOOK_SIGNING_KEY`. Without it an order is
  not sent.
- The image of `stack/dev/demo_orders.Dockerfile`, on an origin of its own over `https`, with
  `METRICS_BOOK_URL`, `APP_ORIGIN` and `METRICS_BOOK_SIGNING_KEY`. It needs no volume. Run it with a read-only
  file system, no capabilities, a memory limit of 256 MiB and one copy: its orders are in its
  memory. It takes 50 connections, 16 KiB a request and five seconds to send one.
- `APP_ORIGINS` on the api with that origin.

A guest can send 5 orders a day, 20 an hour come from one address and 500 a day from all guests.
These are in the database (`action_send_enqueue_guest`) and no setting changes them.
All guests share 600 tokens a minute, and 600 presses, `MB_APP_GUEST_TOKENS_PER_MINUTE` on the api.
Before the live demo gets the app, the edge must pass on each visitor's own address
([Harden the edge](#harden-the-edge)). Until then all visitors behind one Cloudflare location
share one allowance, and one of them can use it up.

## Deploy a release

After a release's wheel is on PyPI, deploy it from a checkout of that release:

```bash
stack/dev/demo.sh deploy 0.5.27
```

It builds a new stack beside the live one on the next free loopback port from 18790 and recreates api, anfra and jobs with the demo's settings, which stops the chain `mb dev up` started seconds into its load.
It then runs the first chain to its end with `mb dev run chain --wait` (40 minutes in all, retries included) and requires it to pass, and runs the visitor checks below on the new stack's port.
Only when every check passes does it write a new Caddyfile, the whole file, serving the demo host alone, validate it in a throwaway container of the edge's own image, and restart the edge, which takes about a second.
It then asks the edge for `/health` and requires the new version. If the edge does not serve it, the old Caddyfile goes back.
The old stack keeps running. Check the new one through the public address, then remove the old one:

```bash
stack/dev/demo.sh check
stack/dev/demo.sh status
stack/dev/demo.sh retire /srv/demo/0.5.26-20261220T084304Z
```

`retire` refuses the live stack and any stack the Caddyfile still names. It runs `mb dev reset`, which removes that stack's containers and volumes, then removes its folder.
A failed deploy leaves the live demo unchanged; its folder's `deploy.log` says why, and `retire` removes it.
`stack/dev/demo.sh apply [DIR]` writes the demo's settings to a running stack again, recreating api, anfra and jobs, then runs the checks. It stops a chain that is running, so run it outside 00:30 UTC.
Settings, all optional: `DEMO_ROOT`, `DEMO_ORIGIN`, `DEMO_EDGE`, `DEMO_CADDYFILE`, `DEMO_TOOLS_IMAGE`, `DEMO_PORT` and `DEMO_CODE_OWNER`. `stack/dev/demo.sh` with no arguments lists the commands.

### What the visitor checks cover

`stack/dev/demo.sh check` sends each request with the public host and origin and no credential, and fails on any of these:

- `/health` answers 200 with the deployed version.
- `/api/v1/me` answers `kind: "anonymous"`.
- `/`, `/api/v1/shell` and `/api/v1/pages/management/overview` answer 200, and no input of that page is behind. A records type with no rows, such as `budget` in the sample, has no load time, so the page counts it as behind; the check names it under `records_without_rows` and does not fail on it.
- A query of `ecommerce_sales` for `number_of_orders` returns more than zero.
- `/api/v1/pages/management/overview/preview?theme=dark` answers a PNG.
- `GET /api/v1/admin/people`, `GET /api/v1/ops/metrics` and `POST /api/v1/admin/access/changes` are refused, and so is a bad bearer token.
- `POST /api/auth/oauth2/register` answers 404, and the dev sign-in is refused.

A visit in a clean browser at 1920 and 375 pixels wide, through the public address, finishes the check.

### Roll back

To go back to a stack that still runs, point the edge at it again. It runs the visitor checks on that stack first:

```bash
stack/dev/demo.sh switch /srv/demo/0.5.26-20261220T085716Z
```

Each switch also keeps the edge's previous Caddyfile beside it as `Caddyfile.before-<stack folder>`.
To take the demo off the internet, remove its DNS record in Cloudflare; do not switch it to DNS-only, which exposes the origin.

## Harden the edge

These controls are what the threat model's B11 asks of a demo on a VM of its own. The demo today shares a test host and its Caddy edge uses `tls internal` with Cloudflare's Full mode, so they are open go-live work.
Caddy sees Cloudflare's addresses, not the visitor's: until it trusts Cloudflare's ranges and forwards the visitor's address, visitors behind one Cloudflare location share one address's allowance.
`stack/dev/demo.sh` writes the whole Caddyfile on every switch, so the certificate and trust settings below go into its `switch` function, not into the file by hand.

1. In Cloudflare DNS, create the demo record pointing to this server and enable the proxied cloud.
2. Install a Cloudflare origin certificate for that hostname in Caddy, in place of `tls internal`, and select [Full (strict)](https://developers.cloudflare.com/ssl/origin-configuration/ssl-modes/full-strict/).
3. Cache static CSS, JavaScript, fonts and icons using [Cloudflare's static caching](https://developers.cloudflare.com/cache/get-started/). Bypass `/api/`, sign-in, HTML and responses carrying cookies.
4. Restrict origin HTTP and HTTPS to [Cloudflare's published IPv4 and IPv6 ranges](https://www.cloudflare.com/ips/). Refresh both lists when Cloudflare changes them.

Docker-published traffic bypasses ufw, so put the ingress rule in [`DOCKER-USER`](https://docs.docker.com/engine/network/firewall-iptables/), before its final RETURN.
For the public interface only, allow ESTABLISHED,RELATED traffic, allow new TCP traffic to the origin's original destination ports 80/443 from those ranges, then drop all remaining forwarded inbound traffic.
Use conntrack's `--ctorigdstport`, since DNAT has already changed the destination port.
Apply equivalent IPv6 rules or disable public IPv6 and omit AAAA records.
Keep the api on its loopback port; Caddy uses host networking, so restrict host INPUT to the same ranges too.
Persist the reviewed rules in a root-owned systemd oneshot with `After=docker.service` and `PartOf=docker.service`, enabled at boot and reapplied after Docker starts.
Verify the rules after reboot and from outside Cloudflare: direct-origin requests must fail while the proxied hostname works.

Set Caddy's [`trusted_proxies`](https://caddyserver.com/docs/caddyfile/options#trusted-proxies) server option to only the same Cloudflare ranges, so it keeps the visitor's address in `X-Forwarded-For`.
Set the api's `TRUSTED_PROXIES` to the edge network's gateway and those ranges, never all addresses: the api walks `X-Forwarded-For` from the right past trusted hops.
Otherwise every visitor counts as one address and per-address allowances collapse.
Check from two independent networks: exhaust one address's allowance, confirm it gets 429 with `Retry-After`, and confirm the other still succeeds.
Do not spoof forwarding headers as a substitute for this check.
