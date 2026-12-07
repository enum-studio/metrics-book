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
  build cache idle that long once the cache is over 50 GB. On this daemon it
  also removes anonymous volumes nothing uses. It never touches an object
  without the label, one labelled `docker-stack-reaper.keep`, a pulled base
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
`/srv/checkouts/main` is the checkout the scripts run from, and the
container runs `mb dev clean` from its environment, so it lives under the
mounted folder. To take a newer `main`, pull it and run `install` again,
which also rebuilds the image after a pin changed. `install` refuses while a
run holds its lock. It builds the image and starts the container with:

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

A stack can run on the container's own daemon beside the tests, as the
public demo does. Replacing the container keeps it: the inner daemon's images,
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
address on Docker's bridge, as the demo's proxy does. A new container usually
gets the same address, but not always, and `install` cannot keep it: it only
detects a move. It reads the address before it stops anything, refuses when
there is none, compares it right after the new container starts, and fails
naming both when it moved, before waiting for the inner stacks: point the
proxy at the new address. It also names the inner containers that publish
ports on the old address, as the demo's proxies do: they cannot start until
their stack publishes on the new one.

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

`mb check` sizes its budget from the host: containers of running checks may
claim twice its CPUs. On a VM that also runs proofs, or where many stacks
starting at once overload it, set a lower budget for the run. The script passes
`MB_CHECK_CPUS` and `MB_CHECK_CONTAINER_CPUS` on to `mb check` when set:

```bash
MB_CHECK_CONTAINER_CPUS=12 /srv/checkouts/main/stack/dev/test-vm.sh full $SHA
```

One test file:

```bash
/srv/checkouts/main/stack/dev/test-vm.sh proof $SHA -- uv run pytest stack/e2e/demo_flood_test.py
```

Each clones the commit to `/srv/checkouts/$SHA` with `main` and no other
ref, since `/srv/mb.git` may hold history `gitleaks_history` must not scan.
It runs `setup.sh` and the command in the container, and exits with the command's exit code. Ctrl-C
stops the run in the container too. Two runs of one commit do not overlap:
the second refuses while `/srv/checkouts/$SHA.lock` is held. The results
stay in `/srv/checkouts/results/$SHA/<kind>-<time>/`:

- `summary.txt` and `summary.json`: the exit code, the duration, and the
  free disk before and after;
- `log.txt`: the run's output, and for a full run `check.json`, the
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

## The merge queue's full suite

A pull request lands through GitHub's merge queue. The queue builds the
merged tree on a `gh-readonly-queue/main/pr-<n>-<sha>` branch, and `main` moves
only when every required check passes on it. The light checks run on Actions.
The `Full suite` check runs here: `merge-queue.sh` polls every 30 seconds,
runs `test-vm.sh full <sha>` for the oldest live queue commit it has not
finished, one at a time, and posts the result to GitHub as a commit status
named `Full suite`. A queue ref that disappears while a run is going (GitHub
dropped the group) stops the run and the commit's processes in the test
container, and posts nothing more.

Only a GitHub App that this VM alone holds posts `Full suite`, and the
ruleset pins the required check to that app, so no workflow or pull request
can satisfy it. The poller also posts `success` ("Runs on the test VM in the
merge queue") on each open pull request head, once, so a pull request can
enter the queue; on the queue commit itself the real run decides.

What it runs: commits from this repository's own branches, queued by a
writer, as root-equivalent code on the test VM, because the test container is
privileged and the `mb` user can use Docker's socket, which is root-equivalent.
The service unit's settings limit accidents; they do not contain a hostile
queue commit or a compromised poller. This VM also serves the public demo. So
the poller asks GitHub's GraphQL API which entries are live in the merge queue,
and runs a commit only when it is a live entry's head commit and its pull
request is not from a fork. A queue-shaped ref alone decides nothing.

Writers can queue a fork's pull request, so the poller refuses it twice over.
It posts `Full suite` as a pass-through only on heads of pull requests from
this repository, never on a fork's head and never on a commit under a queue
ref, so a fork pull request cannot enter the queue. If a fork's entry is live
anyway, the poller posts one `failure` on it ("Fork pull requests do not run
on the test VM") and runs nothing that cycle, because the groups queued behind
it contain its code; GitHub rebuilds them when the fork leaves the queue. Any
API error runs nothing, and the poller tries again next cycle. A run's result
is stored before it is posted, and a failed post is retried without running the
suite again. The poller logs a warning when GitHub's answer hits its limit of
50 queue entries or 100 open pull requests. A queue commit can
rewrite the poller itself (`docs/security/threat_model.md`, The test VM and
the merge queue), so only writers you trust may queue.

It is a service, not an Actions runner: on a public repository a fork's pull
request could reach a self-hosted runner.

A person sets it up, once.

1. Create a GitHub App owned by the organisation, with these repository
   permissions and nothing else: Commit statuses read and write, Pull requests
   read, Merge queues read, Metadata read. No webhook, no user access, and
   "Only on this account". Install it on this one repository.
2. Generate a private key for the app and write it as the user that runs
   proofs (`mb` below), with mode 600, in a shell where it never passes through
   an agent. The script refuses a missing file, a symlink, a file another user
   owns, a file group or others can read, and a folder for it that another user
   owns or group or others can write. It checks again before each signing:

   ```bash
   install -d -m 700 ~/.config/metrics-book ~/.local/state/metrics-book
   umask 077
   cat > ~/.config/metrics-book/merge-queue-app.pem   # paste the key, then Ctrl-D
   ```

3. Put the app's id and the state folder in a drop-in, because a system unit
   cannot name the service user's home. Run `sudo systemctl edit merge-queue`
   and write:

   ```ini
   [Service]
   Environment=MB_QUEUE_APP_ID=<the app's id>
   ReadWritePaths=<mb's home>/.local/state/metrics-book
   ```
4. Install and enable the service, as root:

   ```bash
   sudo install -m 644 /srv/checkouts/main/stack/dev/merge-queue.service /etc/systemd/system/
   sudo systemctl daemon-reload
   sudo systemctl enable --now merge-queue.service
   ```

5. In the repository's settings, add `Full suite` to the required checks of
   the `main` ruleset, choose this app as its source, and enable the merge
   queue.
   The gate rests on two things you keep true: the required check
   `Full suite` is pinned to this app's integration id, and the ruleset's
   bypass list stays empty for it. It also assumes GitHub never makes a queue
   head equal to an existing pull request head (queue commits are always new
   commits).

The service can write only the state folder (`~/.local/state/metrics-book`,
where finished commits and the open heads already posted on are kept as one
file each), `/srv/mb.git` and `/srv/checkouts`; the rest of the home is
read-only. That limits accidents only: Docker's socket stays reachable, and
whoever can use it is root-equivalent, so a hostile queue commit or a
compromised poller is not contained. Without the drop-in's `ReadWritePaths`
the state folder cannot be written, and the poller refuses to start and says
so. The app's key signs a ten-minute JWT on stdin; the JWT buys an
installation token valid for an hour, kept in memory and renewed with under
five minutes left. None of them is printed or put on a command line.

Check it with `systemctl status merge-queue` and `journalctl -u merge-queue`.
`merge-queue.sh --once --dry-run` reads GitHub with the app, prints what one
poll would do as JSON lines, and posts and runs nothing. Settings are in the
script's header (`MB_QUEUE_APP_ID`, `MB_QUEUE_APP_KEY_FILE`, `MB_QUEUE_STATE`
and others). Pull the newer `main` into `/srv/checkouts/main` and
`systemctl restart merge-queue` to update the script.
