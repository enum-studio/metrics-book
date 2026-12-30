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

- `venv/`: `metrics-book==<version>` from PyPI, so the stack runs the released core images from `ghcr.io/enum-studio`. A try from a commit has that commit in `core/` instead, and its `mb` and core images are built from it.
- `project/`: `mb init` with `--code-owner`, then `mb templates install ecommerce`, opened exactly as the `anonymous_access` check allows. `stack.yml` loses its `search` mapping and runs the chain daily, `access/anonymous.yml` names the viewer role, and `.env.local` sets `ALLOW_ANONYMOUS_ACCESS=1`. Every template file stays as shipped.
- `demo.override.json`: compose settings layered over `mb dev up`'s overlay. Dev sign-in off, `PUBLIC_BASE_URL` set to the public origin, `TRUSTED_PROXIES` set to the edge network's gateway (the address Caddy's connections arrive from through the published loopback port) and Cloudflare's ranges ([Visitor addresses](#visitor-addresses)), the browsing allowance, the 8% free disk floor, and CPU caps for api (2) and anfra (4).
- `stack.env` (version and port, and what else the stack was built with: a try's commit, the app's origin and port), `deploy.log` (one JSON line per stage) and the `Caddyfile` it serves.

The chain runs once when the stack starts and then daily at 00:30 UTC (`schedules` in `stack.yml`).
The sample regenerates its history up to yesterday in UTC on every load, so the numbers reach yesterday and the freshness chip reads current.
A page counts an input as behind after 36 hours without a load or an answer that there is nothing new, so one missed run still reads as fresh.
The api refuses anonymous requests with `demo_disk_low` while the host's free disk is under its floor.
The demo sets that floor to 8% (`MB_DEMO_MIN_FREE_DISK_PERCENT`), not the default 15%, because it shares a large disk with test runs whose Docker grows and shrinks by tens of gigabytes.
When visitors see "Demo temporarily busy", check `df`, and let `stack/dev/test-vm.sh clean` free test objects.
`DEMO_ROOT/live` names the folder the edge serves.

## The assistant in search

The search page of the demo has an assistant called Mira, with five prepared questions about the sample shop.
Nothing turns it on: the api serves it wherever the project is open without a sign-in.
It needs no key, asks no model and costs nothing ([why](../decisions/ask_in_search.md)).
The questions are in `apps/api/src/ask/prepared.ts`, and `stack/dev/demo.sh check` reads them.

## The Orders app

The sample may hold one app that a visitor opens as a guest, where they draft orders and send them to a pretend supplier
([why](../decisions/auth.md#give-a-visitor-of-the-demo-an-id-of-their-own-in-an-app)).
It is off until a deploy is given `DEMO_APP_ORIGIN`, the app's own public `https` origin, on a host that is not the demo's.

**Setting this opens the sender on the demo's stack: it can send to the Orders app and to nothing else.**
The demo's project has no sync, no connection and one action that sends, to that app; its other actions only write records
in the stack. Whoever sets `DEMO_APP_ORIGIN` is the person who opens the sender's database login.

In this order:

1. **DNS name (the owner).** Create the app's DNS record in Cloudflare, pointing to the demo's server, proxied.
   Where Cloudflare challenges them, let two callers through: the sender's `POST` to
   `/metrics-book/operations/send_order` at the app's host, and the app's reads of the demo's public keys at the demo's host.
2. **Setting.** Put the app's origin in `DEMO_APP_ORIGIN`, from a checkout of the release with its tag.
3. **Try.** The first time, and after a change to these scripts, run `stack/dev/demo.sh try 0.6.0` with the setting: the
   same stack and checks, never live. It needs no edge, so it can run on another host. `press` works on the live stack
   alone. Then `retire` it. Before there is a release, a full commit of this checkout in place of the version builds mb, the
   core's images and the app from that commit. `deploy` takes a release alone, and `switch` refuses a stack built from a
   commit. Try only a commit that a maintainer has read: its `mb` runs with the host's Docker socket. No new stack takes a
   port that the edge's file or another stack in `DEMO_ROOT` names, also while that stack is down, and the run
   stops when one of those files cannot be read. `switch` wants the stack's own containers on its ports. The sender runs in a try, and an order arrives only where the app's public address leads to it.
4. **Deploy.** It stops before the switch if the sender is not up, and says why.

   ```bash
   DEMO_APP_ORIGIN=https://orders.example.com stack/dev/demo.sh deploy 0.6.0
   ```

5. **Check.** Ask the live stack what a visitor gets:

   ```bash
   stack/dev/demo.sh check
   ```

6. **Switch.** The deploy has switched the edge to the new stack itself once its checks passed. `switch DIR` is only for
   [going back](#roll-back).
7. **Press.** Send one order as a guest:

   ```bash
   stack/dev/demo.sh press
   ```

A deploy with the setting:

- adds the app's files to the project, as the anonymous check wants them;
- makes a signing key for this stack alone;
- builds `stack/dev/demo_orders.Dockerfile` from the release's tag and starts one container on a loopback port of its own,
  with a read-only file system, no capabilities, no new privileges, 256 MiB, one CPU at 1024 shares, a limit of 128 processes,
  no core dump past one byte, no volume and none of the stack's networks. It takes 50 connections, 16 KiB a request and five seconds to send one;
- gives that container a bridge network of its own, with traffic between containers off and the stack's fourteenth `/28`
  (`10.x.y.208/28`). The network is not internal, for the app reads the demo's public keys, so what stays
  reachable from it is the internet, the host's open ports, any private network the host is on and a cloud host's metadata
  address (`169.254.169.254`). Rules in `DOCKER-USER` can close the last two;
- writes `APP_ORIGINS` for the api and the jobs service, and the app's host into the same Caddyfile as the demo's;
- starts the stack's own monitoring, which the sender asks for before it starts;
- opens the sender's login, for the role `sync_grant_consumer` alone.

The monitoring is the two services the sender reports to: VictoriaMetrics (128 MiB, half a CPU) and Gatus (64 MiB, half a
CPU), on the stack's internal networks and published nowhere. VictoriaMetrics keeps 3 days, for the demo shares its server. The deploy makes its credentials for this stack as `mb dev up` does, among them an api key of the
`monitoring` service account.

**The demo sends no alert to anyone.** Alertmanager, vmalert and the exporters are not started, so no rule is judged.

The sender's login is opened by `stack/postgres/init/activate_sender`, after Postgres is told to take that role's
connections (`MB_DELIVERY_ROLES=consumer`). Its password is in `sender.env` of the stack's folder, mode 0600, and in the
jobs container's environment as part of `SYNC_GRANT_DATABASE_URL`, so `docker inspect` of jobs shows it. The api is not
given it. The script gets it in the environment of its one run; Postgres keeps a SCRAM verifier. No command line, no log
and no other file holds it. The deploy then asks jobs whether the action worker runs, and waits up to three minutes.

The key is in two files of the stack's folder, both mode 0600: `project/.env.local`, from which the api and jobs containers
get it as `CONNECTION__APP_STARTER__SIGNING_KEY` (so `docker inspect` of those two shows it, as their other such settings),
and `app.key`, which only the app's user can read and the app's container mounts. No command line and no log holds it.
A key file that the app cannot read, or an empty one, stops the app, and with it the deploy.
`retire` removes the container, its image, its network and the folder. A stack deployed without the setting has one host, so switching
to it takes the app's host away.

`check` asks, where the stack has the app: the app's health on its loopback port, that the home page names it, that a guest
gets a token and that a press from another site is refused. On the live stack it also asks the app's health at its public
origin and that the app takes the guest's token. The app reads the demo's public keys, so only the live stack's can pass:
a deploy and a switch run the other checks first. `check` places no order.
`press` sends one order and waits for "sent". When it fails it says which side: press refused, the app refused the draft or
the call, the app not reached, or waiting, which means the sender has not finished it.

A guest can send 5 orders a day, 20 an hour come from one address and 500 a day from all guests.
These are in the database (`action_send_enqueue_guest`) and no setting changes them.
All guests share 600 tokens a minute, and 600 presses, `MB_APP_GUEST_TOKENS_PER_MINUTE` on the api.
The app's orders are in its memory, so it runs as one copy and a restart empties it.

### Check a first try on the server

The tests stand in for Docker and Caddy. Only a server can show what follows, so go through it at the first try and after a
change to these scripts. `DIR` is the stack's folder, `APP` its app's container (`metrics-book-demo-orders-<folder>`),
`PROJECT` what `docker inspect -f '{{index .Config.Labels "com.docker.compose.project"}}' APP` prints.
Steps 1 and 2 need the edge, so do them after the first deploy.

1. Real Caddy takes the file. This prints `Valid configuration`:

   ```bash
   docker exec demo-edge caddy validate --adapter caddyfile --config /etc/caddy/Caddyfile
   ```

2. A forged address is not believed. From a machine outside Cloudflare, ask the server's own address 500 times, each time
   under another name for yourself. The last line counts the answers, and some are 429. Only 200 means that the forged
   addresses were believed, or that the 500 took longer than a minute:

   ```bash
   for i in $(seq 500); do curl -ks -o /dev/null -w '%{http_code}\n' --resolve demo.example.com:443:192.0.2.10 \
     -H "X-Forwarded-For: 198.51.100.$((i % 250))" -H "Cf-Connecting-Ip: 198.51.100.$((i % 250))" \
     https://demo.example.com/api/v1/me & [ $((i % 20)) -ne 0 ] || wait; done | sort | uniq -c
   ```

3. The app reaches the demo's public keys, and no container at the container's own address. The first command prints `200`.
   The second prints `connected` for an address that must answer, so the test itself works: the app's own gateway
   (`10.x.y.209`) and a port that `ss -ltn` shows open on every address, such as 443. Then run it for each container of the
   stack, and for one on another stack's network, at the addresses `docker inspect` gives. Use a port
   that container listens on. Each prints `blocked`; `ECONNREFUSED` means the container was reached.
   An address where nothing is prints `blocked` too, so copy each from `docker inspect`:

   ```bash
   docker exec APP node -e "fetch('https://demo.example.com/api/auth/jwks').then(r => console.log(r.status))"
   docker exec APP node -e "const s = require('net').connect(5432, '10.x.y.66'); const say = (w) => { console.log(w); process.exit(); }; s.setTimeout(3000, () => say('blocked')).on('error', (e) => say(e.code)).on('connect', () => say('connected'))"
   ```

   Whatever `ss -ltn` lists on another address than `127.0.0.1` the app reaches through the host, the edge among them.

4. The limits are in force, now and after a restart of the container or, where the host's other work allows it, of Docker.
   This prints `268435456`, `100000 100000`, `128` and a core limit of 1 byte, which `sh` shows as 0 or 1:

   ```bash
   docker exec APP sh -c 'cd /sys/fs/cgroup && cat memory.max cpu.max pids.max; grep "core file" /proc/1/limits'
   ```

5. The monitors keep 3 days and have no host port. The first command shows `-retentionPeriod=3d`, the second two
   running containers, and no host address beside either:

   ```bash
   docker inspect -f '{{json .Config.Cmd}}' PROJECT-victoriametrics-1
   docker ps --filter name=PROJECT-victoriametrics --filter name=PROJECT-gatus --format '{{.Names}} {{.Ports}}'
   ```

6. Of the three delivery roles only `sync_grant_consumer` can log in. The first row says `t`, the other two `f`:

   ```bash
   docker exec --user postgres PROJECT-postgres-1 psql -U postgres -d metrics_book -c \
     "select rolname, rolcanlogin from pg_roles where rolname in ('sync_grant_consumer', 'sync_result_writer', 'warehouse_export_reader') order by rolname"
   ```

7. `retire` leaves nothing but the project's own images (`docker image ls 'metrics_book_demo-*'`, tagged by the commit of
   `DIR/project`; remove them by hand when the disk is short) and touches no second stack. Note a second stack's containers, then `retire DIR`. The first
   four commands print nothing, `ls` finds no folder, and the second stack's containers are as before:

   ```bash
   docker ps -a --filter label=com.docker.compose.project=PROJECT
   docker network ls --filter label=com.docker.compose.project=PROJECT
   docker volume ls --filter label=com.docker.compose.project=PROJECT
   docker image ls --quiet "$(tr '[:upper:]' '[:lower:]' <<< APP)"
   ls DIR
   docker ps -a
   ```

## Visitor addresses

Every deploy writes a Caddyfile that trusts Cloudflare's published ranges and no others.
The ranges are in `stack/dev/cloudflare_ranges.txt`, with the day they were read.
A deploy and an `apply` refuse a list over 180 days old, and fetch nothing from Cloudflare themselves. A `switch` back
to a kept stack warns and goes on. All three refuse a list that holds anything but networks of `/8` or narrower for IPv4
and `/19` or narrower for IPv6, or whose day has not come.

```bash
stack/dev/demo.sh ranges
```

prints each range added or removed since, and exits 1 when there is one. Take the changes over in the file, set its day,
commit and deploy.

How a visitor's address reaches the api:

1. Cloudflare sets `Cf-Connecting-Ip` to the address it saw, over anything the visitor sent.
2. Caddy reads that header only on a connection from a listed range. From any other address it takes the connection's own.
   It then replaces `X-Forwarded-For` with that one address, so what a visitor wrote there never passes,
   and `X-Forwarded-Host` with the host asked for.
3. The api appends the connection it got, the edge network's gateway, and reads from the right past its
   `TRUSTED_PROXIES`: that gateway and the ranges.

Another Cloudflare customer's proxy connects from the same ranges; Cloudflare still sets the header there.
A remaining risk, not verified: a connection from those ranges is trusted as Cloudflare's HTTP proxy, and Cloudflare's raw
TCP proxying may connect from the same ranges. Whoever sends through it would write the header themselves and could name any
address. Authenticated origin pulls, where Caddy asks for Cloudflare's client certificate, would close it.
A visitor whose own address is inside the ranges, such as a Cloudflare Worker, is counted in a shared allowance.
Check after a deploy from two independent networks: use up one address's allowance, confirm it gets 429 with `Retry-After`,
and confirm the other still succeeds. Do not spoof forwarding headers in place of this check.

## Deploy a release

After a release's wheel is on PyPI, deploy it from a checkout of that release:

```bash
stack/dev/demo.sh deploy 0.5.27
```

It builds a new stack beside the live one on the next free loopback port from 18790 and recreates api, anfra and jobs with the demo's settings, which stops the chain `mb dev up` started seconds into its load.
It then runs the first chain to its end with `mb dev run chain --wait` (40 minutes in all, retries included) and requires it to pass, and runs the visitor checks below on the new stack's port.
Only when every check passes does it write a new Caddyfile, the whole file, serving the demo host and, for a stack with the app, the app's host, validate it in a throwaway container of the edge's own image, and restart the edge, which takes about a second.
If the folder `sites` beside the Caddyfile holds other sites, they go into the same file ([Other sites on the edge](#other-sites-on-the-edge)).
It then asks the edge for `/health` and requires the new version. If the edge does not serve it, the old Caddyfile goes back.
The old stack keeps running as the way back. Check the new one through the public address and use it ([Use it as a visitor](#use-it-as-a-visitor)). Then remove every stack older than that one, so that two remain, the live one and the way back:

```bash
stack/dev/demo.sh check
stack/dev/demo.sh status
stack/dev/demo.sh retire /srv/demo/0.5.26-20261220T084304Z
```

`retire` refuses the live stack and any stack the Caddyfile still names, and refuses where `DEMO_ROOT/live` exists but it finds no edge. It runs `mb dev reset`, which removes that stack's containers and volumes, then removes its folder.
A failed deploy leaves the live demo unchanged; its folder's `deploy.log` says why, and `retire` removes it.
For up to ten minutes after a release, PyPI can serve a package list without the new version, and the deploy stops with `there is no version of metrics-book==<version>`. Remove that folder with `retire` and deploy again once `curl -s -H 'Accept: application/vnd.pypi.simple.v1+json' https://pypi.org/simple/metrics-book/` names the version.
`stack/dev/demo.sh apply [DIR]` writes the demo's settings to a running stack again, recreating api, anfra and jobs (with the app, also the sender's login and the monitoring), then runs the checks. It stops a chain that is running, so run it outside 00:30 UTC.
Settings, all optional: `DEMO_APP_ORIGIN` ([The Orders app](#the-orders-app)), `DEMO_ROOT`, `DEMO_ORIGIN`, `DEMO_EDGE`, `DEMO_CADDYFILE`, `DEMO_TOOLS_IMAGE`, `DEMO_PORT` and `DEMO_CODE_OWNER`. `stack/dev/demo.sh` with no arguments lists the commands.

### What the visitor checks cover

`stack/dev/demo.sh check` sends each request with the public host and origin and no credential, and fails on any of these:

- `/health` answers 200 with the deployed version.
- `/api/v1/me` answers `kind: "anonymous"`.
- `/`, `/api/v1/shell` and `/api/v1/pages/management/overview` answer 200, and no input of that page is behind. A records type with no rows, such as `budget` in the sample, has no load time, so the page counts it as behind; the check names it under `records_without_rows` and does not fail on it.
- A query of `ecommerce_sales` for `number_of_orders` returns more than zero.
- `/api/v1/pages/management/overview/preview?theme=dark` answers a PNG.
- `GET /api/v1/admin/people`, `GET /api/v1/ops/metrics` and `POST /api/v1/admin/access/changes` are refused, and so is a bad bearer token.
- `POST /api/auth/oauth2/register` answers 404, and the dev sign-in is refused.

### Use it as a visitor

The checks above only ask for pages. A page that opens can still break when a visitor presses something: in 0.9.0 every check passed, while Table and sorting in Mira's answers ended on an error page.
So after each move, open the public address in a clean browser, at 1920 and at 375 pixels wide, and use it:

- In `/search`, press each of Mira's prepared questions. In an answer with a chart, press Table. In an answer with a table, sort by a column. The address stays `/search`, and the rows change.
- On the report page with the map (`/pages/management/areas`), pick a city. The list shows fewer places.
- Open two report pages, and sort a table or press Table on them.
- Open the Orders app (`/apps/app_starter/orders`). It lists its orders.

No page shows "Something went wrong" or is wider than the screen. The demo limits how much one visitor may ask for, so run at most two pages at a time; a 429 comes from the visit, not from the release.

### Other sites on the edge

The edge can serve another small site of the same host beside the demo. Each is one file, `sites/<name>.caddy` in the folder of the Caddyfile (`/srv/demo-edge`), with a site block of its own:

```
counts.example.com {
	tls internal
	reverse_proxy 127.0.0.1:18890
}
```

Each switch adds these files to the Caddyfile it writes, so a move keeps them. A file that cannot be read or does not validate is left out with a warning, and the demo is served without it. The edge container reads only the Caddyfile, so a new or changed file counts from the next switch. To take it up at once, switch to the live stack again, which restarts the edge:

```bash
stack/dev/demo.sh switch "$(cat /srv/demo/live)"
```

Whoever can write in that folder decides what the edge serves, so it stays root's. What a site proxies to listens on `127.0.0.1` only, and the block opens only the paths that are meant to be public.

### Roll back

To go back to a stack that still runs, point the edge at it again. It runs the visitor checks on that stack first:

```bash
stack/dev/demo.sh switch /srv/demo/0.5.26-20261220T085716Z
```

Each switch also keeps the edge's previous Caddyfile beside it as `Caddyfile.before-<stack folder>`.
To take the demo off the internet, remove its DNS record in Cloudflare; do not switch it to DNS-only, which exposes the origin.

## Harden the edge

These controls are what the threat model's B11 asks of a demo on a VM of its own. The demo today shares a test host and its Caddy edge uses `tls internal` with Cloudflare's Full mode, so they are open go-live work.
A deploy already trusts Cloudflare's ranges in Caddy and in the api ([Visitor addresses](#visitor-addresses)).
The certificate settings below go into the `site` function of `stack/dev/demo.sh`, which writes each host, not into the file by hand.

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
