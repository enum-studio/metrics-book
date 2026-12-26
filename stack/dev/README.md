# The development environment

`setup.sh` installs the tools the core needs (uv, sops and age at pinned,
checksummed versions, pnpm at the version `package.json` pins, and on Linux
Chromium's system libraries at the Playwright version `apps/web` pins), then
the Python and Node dependencies and the Chromium builds both Playwrights
launch. It is the only list of those versions. The
devcontainer (`.devcontainer/devcontainer.json`) and the cloud agent
environments run it.

## The test image, for a Linux host with only Docker and git

`test.Dockerfile` is the devcontainer as one image: the same base image, its
own Docker daemon (docker-in-docker), the Node the API image ships, and
`setup.sh --tools-only`. The CLI policy tests use the real `codex execpolicy`
command on PATH. The image installs Codex from the existing
`stack/agent_evals/package-lock.json`, including the native package and
integrity pin for Linux amd64 or arm64. The build checks the version and
the policy command offline. A test VM needs nothing installed but Docker and git.
Every test, full run and Docker proof runs inside it, so what passes there
does not depend on what someone installed on the host.

Docker-in-docker keeps every path, port and bind mount inside one machine, as
Docker Desktop does on a Mac: a test that publishes a port on 127.0.0.1 or
bind-mounts a temp folder needs no matching path on the host. The daemon's
images live on a named volume, so they survive a restart and a rebuild. One
container serves every run at once, as one engine serves a Mac.

Chromium in the image is told nothing about network changes. The daemon
adds and removes a network interface whenever a run starts or stops a stack,
in the network namespace Chromium shares. Chromium watches its addresses and
aborts every page load in flight on a change, with
`net::ERR_NETWORK_CHANGED`, so a browser test failed whenever another run
started a stack beside it. `chromium-quiet-network.c`, listed in
`/etc/ld.so.preload`, loads into every process of the image and refuses
Chromium's own binary the routing netlink socket it watches with; Chromium
then treats the network as always up. No environment variable carries it,
so the report renderer's Chromium, started with a cleaned environment, gets
it too. Every other process and socket is untouched, and the image build
proves both. A test need not retry a load for it.

The daemon keeps at most 50 GB of build cache that no image uses.
`test-daemon.json` becomes its `/etc/docker/daemon.json` and sets BuildKit's
`defaultMaxUsedSpace`, which every generated garbage collection rule uses.
Without it, Docker 29 sizes the cap from the disk: on a Linux test VM it
kept up to 375 GB for 60 days and collected only once less than 94 GB was
free. That let cache reach 159 GB by 1 December 2026, most of it from one
day's merge gate. A cold build of every image the tests use needs roughly 15
to 20 GB of cache. The jobs image alone left 9.3 GB, and each later commit
adds about 80 MB to it, because `stack/runner/Dockerfile` keeps the
dependencies' venv in a layer of its own. The VM runs merge gates for
several branches at once, so 50 GB keeps two or three branches' base layers
warm without one evicting another. It still leaves over 100 GB of the 503 GB
disk free beside the images. The cap applies when the container is next
replaced. The same file rotates container logs at 10 MB, three files each,
and labels the daemon `org.metrics-book.test-host=true`, which tells
`mb dev clean` this daemon serves tests only.

The cap cannot collect cache that an image still uses. With the containerd
snapshotter, an image's layers count as build cache: on 1 December 2026, 46
of the 72 GB of cache belonged to the 175 images the daemon held. So the
images, containers, volumes and clones have to go too, and on 2 December
2026 what test runs left had filled 87% of the 503 GB disk while the demo's
own data was 0.4 GB. Nothing here needs a person to clean up:

- Every container, network, volume and image the tests make carries
  `org.metrics-book.test-checkout` with its checkout's path, and the
  Python layer adds the run and its owner process
  (`apps/cli/src/metrics_book/dev/test_resources.py`). The api's test stack
  (`apps/api/test/compose.yml`) labels its services, network and volumes,
  and names every volume, so no test leaves an anonymous one. A pytest
  session removes its run's objects when it ends, also on failure and
  interrupt, and `mb check` removes a checkout's older test images.
- `mb dev clean` removes what a run could not: test objects older than six
  hours that nothing uses, every object of a finished clone, the clone, and
  build cache idle that long once the cache is over 50 GB. On this daemon the
  cap is 10% of the disk Docker keeps its data on, from 10 to 50 GB, the
  daemon's own limit above, and over it younger idle cache goes too, longest
  idle first, until the cache fits, but never cache used within the last
  hour (or within `--older-than`, if that is shorter). BuildKit's own
  collection lets the cache run past its limit between rounds, and pruning
  only cache six hours idle left 79 GB on a busy 1 TB VM.
- Over the cap on this daemon, the images `mb build` and `mb dev up` made more
  than six hours ago go first, if no container uses them. An image's layers
  are cache no prune can take: on 22 December 2026 images held 68 of one
  server's 81 GB of cache, and 120 of its 157 images were such builds. A later
  build makes such an image again. They carry no test label but
  `org.metrics-book.built-image` with their own repository name, and an image
  without it, or with another name in it, stays: a tag such as
  `shop-api:<commit>` alone does not say who built it. One built before the
  label existed stays too, until a person removes it.
- The clean looks again just before it removes: an image whose tag has moved
  to another image stays, and a container with a volume labelled
  `docker-stack-reaper.keep` goes without its volumes.
- The clean measures the cache after each prune, and reports the bytes that
  went. Where the cache is still over its cap, `build_cache_left` in the JSON
  says what holds it: images that stay, a running build, cache used within the
  hour, or idle records Docker kept.
- On this daemon it also removes anonymous volumes, and untagged images an
  hour old, that nothing uses: the layers each rebuild leaves behind. An image
  pulled by digest alone, as compose pulls a pin, has no tag but keeps its
  digest, and stays. Beyond these it never touches an object without the
  label, and never one labelled `docker-stack-reaper.keep`, a pulled base
  image such as anfra's pins, or a running container whose owner and
  checkout still exist. `--dry-run --json` lists each object, why and its
  bytes.
- The test container runs it every hour (`test-janitor.sh`, log in
  `/var/log/mb-test-janitor.log`), and `test-vm.sh` runs it before a run
  when less than 20% of the disk is free and after every run.

Do not use `docker buildx prune --max-used-space`. When images hold more
than the target, it deletes what it can and then never exits.

On an amd64 host the test image emulates arm64. Its entrypoint registers
qemu-aarch64 with binfmt_misc, which is kernel-wide, and refuses an existing
entry that is unsafe or another image's. The entry lasts while the container
restarts with the host, so the first container's qemu keeps serving after a
rebuild: to take a newer qemu pin, write `-1` to
`/proc/sys/fs/binfmt_misc/qemu-aarch64`, then replace the container.
Because the kernel can lose the entry while the container lives, `test-vm.sh`
runs `mb-test-entrypoint --binfmt` in the container before every run, which
registers it again under the same checks. A container built before that flag
exists fails the run with a message to run `install`, which rebuilds it. If a
VM's `/proc/sys/fs/binfmt_misc` lacks `qemu-aarch64` with the container up,
`install` is the fix; nothing is installed on the host by hand.

Inside it, as on any Linux engine, `host.docker.internal` resolves only in a
container started with `--add-host host.docker.internal:host-gateway`, and
then names the test container, where the tests listen.

## Setting up a test VM

A Linux VM needs Docker Engine and git, and a user with uid 1000 (the
image's user) in the `docker` group. Then, once:

```bash
sudo install -d -o 1000 -g 1000 /srv/checkouts /srv/mb.git
```

```bash
git clone --mirror https://github.com/enum-studio/metrics-book.git /srv/mb.git
```

```bash
git clone /srv/mb.git /srv/checkouts/main && /srv/checkouts/main/stack/dev/test-vm.sh install
```

`/srv/mb.git` is where commits are cloned from; each run fetches it first.
The scripts take the mirror `/srv/checkouts/main` was cloned from, so a VM
that keeps it elsewhere needs no setting for it, as root or as its owner.
`/srv/checkouts/main` is the checkout the scripts run from, and the
container runs `mb dev clean` from its environment, so it lives under the
mounted folder. To take a newer `main`, pull it and run `install` again,
which also rebuilds the image after a pin changed. `install` refuses while a
run is in the container, and holds every slot until it ends, so the runs
queued for a slot start on the new container, though with the copy of
`test-vm.sh` they started with. On a busy host, `test-vm.sh pause --wait`
first, then `install`, then `resume`. It builds the
image and starts the container with:

```bash
docker run --detach --init --privileged --restart unless-stopped \
  --cgroupns=private \
  --ulimit core=1:1 \
  --log-opt max-size=10m --log-opt max-file=3 \
  --name metrics-book-test \
  --env MB_TEST_TOOLS=/srv/checkouts/main \
  --env MB_TEST_CHECKOUTS=/srv/checkouts \
  --volume metrics-book-test-docker:/var/lib/docker \
  --volume metrics-book-test-cache:/home/vscode/.cache \
  --volume /srv/checkouts:/srv/checkouts \
  metrics-book-test
```

`/srv/checkouts` holds one clone per commit, owned by uid 1000. A clone, not
a worktree: a worktree's `.git` points outside the mount.

A stack can run on the container's own daemon beside the tests. It shares the test container's lowest CPU weight, behind
every container on the host, and its jobs do not count as the host's jobs
running. Replacing the container keeps it: the inner daemon's images,
containers and volumes live on the `metrics-book-test-docker` volume, which
the new container mounts again. Before it stops anything, `install` refuses
when the container, running or stopped, keeps its data elsewhere, since
replacing it would lose every inner image, container and volume. It also
refuses when an inner container that is not a test object bind-mounts a path
outside `/var/lib/docker`, `/home/vscode/.cache` and the checkouts folder:
such a path, for example a stack's `./cerbos/config.yaml`, `./postgres/init`
or a `BACKUP_PATH`, lives in the old container's own file system, `docker rm`
deletes it, and the stack would not come back. Move it under the checkouts
folder first. Device files such as `/dev/null`, which `stack/compose.yml`
binds for a key file that is not set, are fine; `/dev/shm` and `/dev/mqueue`
are not.

A stopped container cannot be looked inside, so `install` cannot check its
stacks' bind mounts or addresses. It refuses one: start it with
`docker start metrics-book-test` and run `install` again, or replace it
unchecked with `install --yes`.

Replacing the container takes such a stack down for about a minute. When one
runs (an inner container with no test label, or one labelled
`docker-stack-reaper.keep=true`), `install` names it and stops nothing;
`install --yes` accepts the outage. It builds the image first and checks the
run locks again, since a run may have started during the build. Then it stops
the inner daemon as a host shutdown would, so every inner container gets
SIGTERM and Postgres shuts down cleanly, waiting up to two minutes for it. It
counts the daemon as stopped only when `pgrep` finds none; any other answer,
such as a failed `docker exec`, stops `install` before it replaces anything.
If the daemon does not stop, the inner stacks may already be down:
`docker restart --time 60 metrics-book-test` starts the daemon again, and with
it every container set to restart. Otherwise `install` stops the container
with a 60 second grace and starts the new one, whose
daemon starts again each container with the restart policy `always` or
`unless-stopped`, as every service in `stack/compose.yml` has. `install`
waits up to three minutes until each of those runs again, names them, and
fails naming any that did not. A container without such a policy stays
stopped, and `install` names it first.

Something on the host may reach an inner stack through the container's
address on Docker's bridge. A new container usually
gets the same address, but not always, and `install` cannot keep it: it only
detects a move. It reads the address before it stops anything, refuses when
there is none, compares it right after the new container starts, and fails
naming both when it moved, before waiting for the inner stacks: point the
proxy at the new address. It also names the inner containers that publish
ports on the old address: they cannot start until their stack publishes on
the new one.

The public demo runs on the host's own Docker instead, started by
`stack/dev/demo.sh` from a released wheel (`docs/operations/public-demo.md`).
Its jobs count as the host's jobs, so its daily chain takes test slots as any
host stack's does, and `install` leaves it running.

The cleanup never touches such a stack: its objects carry no test label, and
a clone a running container bind-mounts is never removed.

### Once, on a VM set up before the test labels

Test objects made before the labels carry none, so `mb dev clean` never
removes them:

- the api's Compose projects `mb_api_test_*`, whose fixed subnets make later
  stacks fail with "Pool overlaps with other one on this address space";
- the api fixtures: warm anfra, Cerbos and VictoriaMetrics carry only
  `metrics-book.api-run`, and anfra's seed container and the connection
  recovery test's container and network carry nothing;
- the Python test layer's stacks: `mb_e2e_*`, `mb_runner_test_*`, the preview
  stacks `preview_<32 hex>_gw*`, `mb_p12_*` and `mb-<commit>-gw<n>-*`.

Remove them once:

```bash
/srv/checkouts/main/stack/dev/test-vm.sh migrate
```

A run on the older scripts takes no lock and makes the same names, so
`migrate` removes only objects created more than six hours ago, and an
`mb_api_test_*` project only when its newest container is. It downs each such
project with its volumes, removes such containers with their anonymous
volumes, and removes such unused volumes and networks. It touches nothing
labelled, nothing labelled `docker-stack-reaper.keep=true` and nothing else,
and stops at the first listing that fails. Creation times are compared in UTC,
whatever offset Docker prints them with. Objects
younger than six hours stay for a later `migrate`.

The private cgroup namespace keeps controller setup inside the test container.
On cgroup v2, the entrypoint refuses to move processes or enable controllers
unless `/proc/self/cgroup` names its private root (`0::/`). Keep the explicit
`--cgroupns=private` flag even when the Docker daemon defaults to it.

The outer container's `--ulimit core=1:1` gives tests launched by
`docker exec` a one-byte soft and hard limit. The private daemon defaults
nested test containers to the same limit. An explicit limit on an inner
container overrides that default, so hard-zero refusal tests still reach the
production guard. Recreate the outer container to apply its launch flags.

## Running a proof or a full run

A full run of one commit:

```bash
/srv/checkouts/main/stack/dev/test-vm.sh full $SHA
```

A full run leaves some checks and tests out by design: `left_out_by_design` in
`mb check --all --e2e --dry-run --json` lists them. `release` runs all of them,
only when a maintainer asks; a tag needs what `AGENTS.md`'s Through Git rule 6
lists, not this run:

```bash
/srv/checkouts/main/stack/dev/test-vm.sh release $SHA
```

`mb check` sizes its budget from the host: the workers, containers and image
builds of the running checks share its CPUs. On a VM that also runs proofs, set a
lower budget for the run. The script passes `MB_CHECK_CPUS` on to `mb check` when
set:

```bash
MB_CHECK_CPUS=12 /srv/checkouts/main/stack/dev/test-vm.sh full $SHA
```

One test file:

```bash
/srv/checkouts/main/stack/dev/test-vm.sh proof $SHA -- uv run pytest stack/e2e/demo_flood_test.py
```

A command that needs a key, such as a paid test, reads it from standard input with
`--stdin`. Without it a proof's command has no input. This reads the key file on your
own machine and sends it over ssh:

```bash
ssh "$HOST" /srv/checkouts/main/stack/dev/test-vm.sh proof --exclusive --stdin $SHA -- \
  "bash -c 'SOME_KEY=\$(cat) exec uv run --frozen pytest -n 0 path/to/test_file.py'" < key.json
```

Keep `--exclusive`: every run shares one test container and one user, so a run beside
it could read the key from the command's environment.

The script never reads the value: it goes to the command alone, so it is in no command
line, no summary and no file of the run. That holds only if the command keeps it so. What
the command prints is in `log.txt`, and a container it starts with the key in its
environment has it in Docker's own record until that container is removed. `--stdin`
refuses a terminal, `--tests`, `full` and `release`.

Each clones the commit to `/srv/checkouts/$SHA` with `main` and no other
ref, since `/srv/mb.git` may hold history `gitleaks_history` must not scan.
It runs `setup.sh` and the command in the container, and exits with the command's exit code. A proof stops after 10 minutes,
counted from when it gets its slot, not while it waits. `proof --minutes N SHA -- CMD`
sets another limit, a whole number from 1 to 60. On the limit the run stops as a
killed run does, its clone, containers and results cleaned and kept as usual, and
exits 124 with a message naming the limit and `--minutes`; `summary.json` has
`timed_out` and `limit_minutes`. `--exclusive` proofs obey it too. `full` and
`release` have no limit. Ctrl-C, a kill or a lost ssh session
stops the run in the container too: `stop-run.sh` sends SIGTERM to every
process the command started, found by the run's mark `MB_TEST_RUN` in their
environment and by the tree of its first process while that process still
carries the mark, so an orphaned `mb check` or pytest child goes too and a
reused pid is never followed, and SIGKILL to what is left after 30 seconds.
A stop in the run's first seconds waits up to ten for the command to start. The reaper then removes
their containers. A SIGKILL to `test-vm.sh` itself still leaves the run going.
Two runs of one commit do not overlap:
the second refuses while `/srv/checkouts/$SHA.lock` is held.

Runs share the VM through slots, one for every 5 CPUs and 15 GiB Docker has
(the smaller count, at least one): a 16-core, 64 GB VM runs three at once,
and a 12-core, 32 GB VM two. Three runs at once on the 64 GB VM used 25 GiB
in all, about 8 GiB a run, so 15 GiB of host leaves room to spare.
A run takes a free slot or waits for one in the order the runs asked, and
prints its place in the queue while it waits. The slot is a lock in
`/srv/checkouts/slots/`, so it goes when the run exits, however it exits; a
run killed outright frees it once its `docker exec` has ended too.
`MB_TEST_SLOTS` sets the number instead.

While a stack's jobs on the host are running, new runs get fewer slots:
`MB_TEST_BUSY_SLOTS`, 1 unless set. The jobs count as running when the
host's Compose `jobs` containers used `MB_TEST_BUSY_CPUS` CPUs or more, 1
unless set, between two samples of their cgroups' CPU time, and for 10
minutes after, which bridges the quiet moments between a chain's jobs.
A run takes a slot only while fewer than that many are held; runs already
going keep theirs. An exclusive run waits until the jobs have ended, since
a timing beside them would read their load, and the runs queued behind it
wait with it. Every run's `summary.json` says whether it was exclusive,
whether the jobs were running when it started, and `jobs_cpus_during`, the
CPUs the jobs containers used on average while it ran, or `null` when the
host had none at the run's start: a timing is clean only when that is near
0 or `null`. A jobs container whose cgroup CPU time cannot be read, or a failed
listing, is said in the run's output: the jobs then count as not running.
Fewer runs is what helps the live stack here: its readers paid about a
quarter more beside a full test load, under a hard CPU cap as much as
without one.

A timing quoted in a pull request comes only from an `--exclusive` run, or,
for a timing taken outside the test container, from a paused VM. A
measurement needs the VM to itself. `proof --exclusive` and
`full --exclusive` take every slot at once when they reach the head of the
queue, and the runs behind them wait until they end. For a measurement
outside the test container, such as a live stack's own timing, pause the
VM: `test-vm.sh pause --wait "REASON"` holds new runs, lets the running ones
finish and returns once every slot is free. Queued runs print the reason.
`test-vm.sh resume` lets them go on. Started as root, any command runs
again as the user that owns the checkouts folder, since root's git would
refuse that user's clones. Only the caller's `MB_TEST_*` and `MB_CHECK_*`
settings go along; sudo drops the rest of the environment. The script works
on the folder the installed test container uses, read from its environment,
or with no container on the folder that holds the script's own checkout. A
run, pause, resume, clean or migrate that names another folder with
`MB_TEST_CHECKOUTS` is refused, and so is one when Docker cannot say which
folder the container uses: that queue holds no run here. To move the
container, set `MB_TEST_CHECKOUTS` to the new folder and run `install`. A
pause holds test runs only: `clean` and `install` still run, so leave them
for after the window.

Before each run the script sets the test container's share of the host,
and the slots share it. CPU: every CPU, at the lowest CPU weight
(`--cpu-shares 2`, cpu.weight 1), so the host's other containers get the CPU
they ask for first and the tests use the rest. On a 16-core, 64 GB VM
beside a live stack under a full test load, a hard cap of 8 CPUs cost the
live stack's readers as much as this does and gave the tests half the CPU.
`MB_TEST_RESERVE_CPUS` keeps that many CPUs from the tests outright. Memory:
the host less a reserve, the other containers' own memory limits, bounded
to half the host and at least 2 GiB for the host itself; on that VM, 32 GiB,
about 10 GiB a slot. `MB_TEST_RESERVE_GIB` sets the memory reserve instead.
Memory goes down only while the container's anonymous and shared memory
is below the new cap; the kernel drops page cache to fit. A run never starts
above its share: if `docker update` fails, it goes on only under caps the
container already has that fit the share, at the lowest CPU weight, and
refuses otherwise, as on a recreated container. It also refuses when the
container holds more than its share and has no memory cap to keep. The results
stay in `/srv/checkouts/results/$SHA/<kind>-<time>/`:

- `summary.txt` and `summary.json`: the exit code, the duration, and the
  free disk before and after;
- `log.txt`: the run's output, and for a full or release run `check.json`, the
  `mb check --json` document;
- `clean-before.json` and `clean-after.json`: what `mb dev clean` removed.

When the run ends, however it ends, the clone goes with every Docker object
labelled with it. A clone is finished once its results are written and no
run holds its lock. A clone with no results, from a run a reboot cut off,
goes once it has been untouched for six hours, and one from before these
scripts goes once its `/srv/checkouts/$SHA.check.json` is that old. So the
clones folder belongs to the scripts: keep a clone you want to look at
elsewhere. To see what a clean would remove
now, or to run one by hand:

```bash
/srv/checkouts/main/stack/dev/test-vm.sh clean --dry-run --json
```

`setup.sh` in the clone installs only the dependencies and the browsers; the
tools and Chromium's system libraries are in the image. The browsers go to
`~/.cache/ms-playwright`, on the cache volume, where the browser tests look,
so each Playwright version downloads once. Playwright fetches them over HTTPS
from its own CDN without a checksum of its own; that is enough for a
test-only Chromium that opens test pages. The runner image, which renders
real reports, pins its Chromium archive by SHA-256 instead
(`stack/runner/Dockerfile`). Tool versions are pinned in `setup.sh` and
the package manifests named above. After updating a pin, run `test-vm.sh
install` again; the volumes keep the image cache and the uv and pnpm caches.
