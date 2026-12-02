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
replaced.

The cap cannot collect cache that an image still uses. With the containerd
snapshotter, an image's layers count as build cache: on 1 December 2026, 46
of the 72 GB of cache belonged to the 175 images the daemon held. `mb check`
removes a checkout's older test images (the `metrics-book-test-*` tags
labelled `org.metrics-book.test-checkout` with that checkout's path) but
never another checkout's. Each commit here is its own clone, so when a clone
is done, remove its images, then the cache older than three days:

```bash
docker exec metrics-book-test docker image prune --all --force --filter label=org.metrics-book.test-checkout=/srv/checkouts/$SHA
```

```bash
docker exec metrics-book-test docker builder prune --force --filter until=72h
```

Do not use `docker buildx prune --max-used-space` for this. When images hold
more than the target, it deletes what it can and then never exits.

On an amd64 host the test image emulates arm64. Its entrypoint registers
qemu-aarch64 with binfmt_misc, which is kernel-wide, and refuses an existing
entry that is unsafe or another image's. The entry lasts while the container
restarts with the host, so the first container's qemu keeps serving after a
rebuild: to take a newer qemu pin, write `-1` to
`/proc/sys/fs/binfmt_misc/qemu-aarch64`, then replace the container.

Inside it, as on any Linux engine, `host.docker.internal` resolves only in a
container started with `--add-host host.docker.internal:host-gateway`, and
then names the test container, where the tests listen.

Build it from a checkout of `main`, and start it once:

```bash
docker build --file stack/dev/test.Dockerfile --tag metrics-book-test .
```

```bash
docker run --detach --init --privileged --restart unless-stopped \
  --cgroupns=private \
  --ulimit core=1:1 \
  --name metrics-book-test \
  --volume metrics-book-test-docker:/var/lib/docker \
  --volume metrics-book-test-cache:/home/vscode/.cache \
  --volume /srv/checkouts:/srv/checkouts \
  metrics-book-test
```

`/srv/checkouts` holds one clone per commit, owned by uid 1000, the image's
user. A clone, not a worktree: a worktree's `.git` points outside the mount.

The private cgroup namespace keeps controller setup inside the test container.
On cgroup v2, the entrypoint refuses to move processes or enable controllers
unless `/proc/self/cgroup` names its private root (`0::/`). Keep the explicit
`--cgroupns=private` flag even when the Docker daemon defaults to it.

The outer container's `--ulimit core=1:1` gives tests launched by
`docker exec` a one-byte soft and hard limit. The private daemon defaults
nested test containers to the same limit. An explicit limit on an inner
container overrides that default, so hard-zero refusal tests still reach the
production guard. Recreate the outer container to apply its launch flags.

```bash
git clone --quiet /srv/mb.git /srv/checkouts/$SHA && git -C /srv/checkouts/$SHA checkout --quiet --detach $SHA
```

A full run, with its JSON written beside the clone:

```bash
docker exec --workdir /srv/checkouts/$SHA metrics-book-test bash -c 'stack/dev/setup.sh && uv run mb check --all --e2e --json > /srv/checkouts/$SHA.check.json'
```

One test file:

```bash
docker exec --workdir /srv/checkouts/$SHA metrics-book-test bash -c 'stack/dev/setup.sh > /dev/null && uv run pytest stack/e2e/demo_flood_test.py'
```

`setup.sh` in the clone installs only the dependencies and the browsers; the
tools and Chromium's system libraries are in the image. The browsers go to
`~/.cache/ms-playwright`, on the cache volume, where the browser tests look,
so each Playwright version downloads once. Playwright fetches them over HTTPS
from its own CDN without a checksum of its own; that is enough for a
test-only Chromium that opens test pages. The runner image, which renders
real reports, pins its Chromium archive by SHA-256 instead
(`stack/runner/Dockerfile`). Tool versions are pinned in `setup.sh` and
the package manifests named above. After updating a pin, rebuild and replace
the container (`docker rm --force metrics-book-test` and the `docker run`
above); the volumes keep the image cache and the uv and pnpm caches.
