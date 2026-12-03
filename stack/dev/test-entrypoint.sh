#!/usr/bin/env bash
# The test image's entrypoint: starts this container's own Docker daemon as
# root, then runs the command as vscode (uid 1000), the image's user. The
# container runs --privileged.
set -euo pipefail

# arm64 emulation for the security tests that run linux/arm64 on an amd64 host.
# binfmt_misc is kernel-wide, so whichever entry is there, made by this image,
# another test container or the host, is used only if it is enabled, runs this
# image's interpreter and has exactly the flags POF. C would run a foreign
# setuid binary with its owner's credentials; F keeps the interpreter open for
# inner containers.
# Also run by test-vm.sh before each run: the entry is kernel-wide, so
# something else on the host can remove it while this container lives.
register_binfmt() {
  binfmt=/proc/sys/fs/binfmt_misc
  conf=/usr/lib/binfmt.d/qemu-aarch64.conf
  if [ "$(uname -m)" = x86_64 ]; then
    if ! mountpoint -q "$binfmt" && ! mount -t binfmt_misc binfmt_misc "$binfmt"; then
      printf 'mb-test-entrypoint: cannot mount binfmt_misc\n' >&2
      exit 1
    fi
    # The packaged line is registered only if it asks for exactly these flags.
    if ! registration=$(cat "$conf") || [ "$(printf '%s' "$registration" | cut -d: -f8)" != OPF ]; then
      printf 'mb-test-entrypoint: %s must register qemu-aarch64 with flags OPF\n' "$conf" >&2
      exit 1
    fi
    interpreter=$(printf '%s' "$registration" | cut -d: -f7)
    entry=$binfmt/qemu-aarch64
    # A test container starting at the same moment may register first.
    if [ ! -e "$entry" ] && ! printf '%s' "$registration" > "$binfmt/register" && [ ! -e "$entry" ]; then
      printf 'mb-test-entrypoint: cannot register qemu-aarch64 from %s\n' "$conf" >&2
      exit 1
    fi
    if ! grep -qx enabled "$entry" 2> /dev/null ||
      ! grep -qxF "interpreter $interpreter" "$entry" ||
      ! grep -qx 'flags: POF' "$entry"; then
      printf 'mb-test-entrypoint: refusing the qemu-aarch64 binfmt entry: %s; it needs enabled, interpreter %s and flags: POF\n' \
        "$(tr '\n' ' ' < "$entry" 2> /dev/null)" "$interpreter" >&2
      exit 1
    fi
  fi
}

if [ "${1:-}" = --binfmt ]; then
  register_binfmt
  exit 0
fi

if [ "${1:-}" != --start-daemon ]; then
  # sudo resets the environment, so the janitor's folders go as arguments.
  sudo --non-interactive "$0" --start-daemon "${MB_TEST_TOOLS:-}" "${MB_TEST_CHECKOUTS:-}"
  exec "$@"
fi
export MB_TEST_TOOLS=${2:-} MB_TEST_CHECKOUTS=${3:-}
register_binfmt

# Under cgroup v2 a group that delegates controllers holds no process, so
# everything moves to a leaf before dockerd gives containers their limits. A
# docker exec can land in the root group after the move, which makes the write
# fail, so the move and the write repeat, as in moby's hack/dind, up to a bound.
cgroup=/sys/fs/cgroup
if [ -f "$cgroup/cgroup.controllers" ]; then
  # In the host namespace this mount contains host processes. Delegate only
  # from this container's private root, before moving any process or writing.
  if [ "$(cat /proc/self/cgroup)" != '0::/' ]; then
    printf 'mb-test-entrypoint: cgroup v2 delegation requires --cgroupns=private and membership 0::/\n' >&2
    exit 1
  fi
  mkdir -p "$cgroup/init"
  for attempt in $(seq 50); do
    xargs -rn1 < "$cgroup/cgroup.procs" > "$cgroup/init/cgroup.procs" || :
    if error=$({ sed -e 's/ / +/g' -e 's/^/+/' < "$cgroup/cgroup.controllers" \
      > "$cgroup/cgroup.subtree_control"; } 2>&1); then
      break
    fi
    if [ "$attempt" = 50 ]; then
      printf 'mb-test-entrypoint: cannot enable cgroup controllers after 50 moves: %s\n' "$error" >&2
      exit 1
    fi
    sleep 0.1
  done
fi

# A named volume arrives owned by root, and the semgrep rule cache refuses a
# cache folder that anyone else can write.
chown 1000:1000 /home/vscode/.cache
chmod 0700 /home/vscode/.cache

# The socket belongs to vscode's own group, whatever groups a process carries.
# Sudo starts dockerd with a zero core limit. Give nested test containers the
# one-byte default used by the stack. Explicit per-container limits still win.
# The image's daemon.json caps BuildKit's cache; dockerd refuses to start
# if the file is missing or names an unknown setting.
setsid dockerd --config-file /etc/docker/daemon.json --group vscode --default-ulimit core=1:1 > /var/log/dockerd.log 2>&1 < /dev/null &
for _ in $(seq 60); do
  if docker info > /dev/null 2>&1; then
    # The hourly clean (stack/dev/test-janitor.sh), when stack/dev/test-vm.sh
    # started this container with the folders it cleans.
    if [ -n "$MB_TEST_TOOLS" ] && [ -n "$MB_TEST_CHECKOUTS" ]; then
      setsid /usr/local/bin/mb-test-janitor > /dev/null 2>&1 < /dev/null &
    fi
    exit 0
  fi
  sleep 1
done
printf 'mb-test-entrypoint: dockerd did not start\n' >&2
tail -n 40 /var/log/dockerd.log >&2
exit 1
