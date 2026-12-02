#!/usr/bin/env bash
# A test VM's whole flow, from a host with only Docker and git: start the test
# container, run a proof or a full run of one commit in it, keep the results
# and remove what the run left. stack/dev/README.md says how to set a VM up.
#
#   stack/dev/test-vm.sh install [--yes]      build the test image, start it
#   stack/dev/test-vm.sh proof SHA -- CMD...  run CMD in a clone of SHA
#   stack/dev/test-vm.sh full SHA             mb check --all --e2e --json
#   stack/dev/test-vm.sh clean [OPTIONS]      mb dev clean, e.g. --dry-run --json
#   stack/dev/test-vm.sh migrate              once: remove pre-label api test stacks
#
# Every run keeps results/<sha>/<kind>-<time>/ under the checkouts folder:
# summary.json and summary.txt (exit code, duration, free disk before and
# after), log.txt, check.json for a full run, and the reaper's clean-*.json.
# The clone goes once the run ends, however it ends, with every Docker object
# labelled with it. Before a run, when Docker's disk has less than
# MB_TEST_FREE_PERCENT free, the reaper removes stale test objects first.
#
# Settings, all optional:
#   MB_TEST_CHECKOUTS     the clones' folder, mounted at the same path (/srv/checkouts)
#   MB_TEST_SOURCE        the repository commits are cloned from (/srv/mb.git)
#   MB_TEST_CONTAINER     the test container's name (metrics-book-test)
#   MB_TEST_FREE_PERCENT  clean first below this much free disk (20)
set -euo pipefail

checkouts=${MB_TEST_CHECKOUTS:-/srv/checkouts}
source_repository=${MB_TEST_SOURCE:-/srv/mb.git}
container=${MB_TEST_CONTAINER:-metrics-book-test}
free_percent=${MB_TEST_FREE_PERCENT:-20}
# The checkout this script is in. The container runs mb dev clean from it, so
# it lives under the checkouts folder, where the container sees it.
tools=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd -P)

# Never fails: a hung-up terminal must not stop the cleanup after a run.
say() {
  printf 'test-vm: %s\n' "$*" >&2 || true
}

die() {
  say "$*"
  exit 1
}

usage() {
  sed -n '6,10p' "${BASH_SOURCE[0]}" | sed 's/^# *//' >&2
  exit 2
}

check_layout() {
  case "$tools/" in
    "$checkouts"/*) ;;
    *) die "this checkout ($tools) must be under $checkouts, where the test container sees it; clone it there (stack/dev/README.md)" ;;
  esac
}

# Free disk where Docker keeps images, volumes and build cache, as
# "<total bytes> <free bytes> <free percent>".
disk() {
  local root
  root=$(docker info --format '{{.DockerRootDir}}')
  df -P -k "$root" | awk 'NR == 2 { printf "%d %d %d\n", $2 * 1024, $4 * 1024, $4 * 100 / $2 }'
}

# mb dev clean as root in the container, from this checkout's environment:
# root, so it can remove what containers wrote into a clone as another uid.
# PYTHONDONTWRITEBYTECODE keeps root's files out of the vscode-owned venv.
reaper() {
  docker exec --user 0 --env PYTHONDONTWRITEBYTECODE=1 --workdir "$tools" "$container" \
    "$tools/.venv/bin/mb" dev clean --checkouts "$checkouts" "$@"
}

sync_tools() {
  docker exec --workdir "$tools" "$container" uv sync --frozen --quiet
}

install() {
  local confirmed=no
  [ "${1:-}" = --yes ] && confirmed=yes
  check_layout
  [ -d "$source_repository" ] || die "$source_repository does not exist: git clone --mirror the repository there (stack/dev/README.md)"
  refuse_while_running "replacing the container would stop it"
  local running=no returning='' address=''
  if [ "$(docker inspect --format '{{.State.Running}}' "$container" 2> /dev/null)" = true ]; then
    running=yes
    local data
    data=$(docker inspect --format '{{range .Mounts}}{{if eq .Destination "/var/lib/docker"}}{{.Name}}{{end}}{{end}}' "$container")
    [ "$data" = metrics-book-test-docker ] ||
      die "$container keeps its Docker data on '${data:-no volume}', not metrics-book-test-docker; replacing it would lose every inner image, container and volume. Move the data to that volume first"
    address=$(docker inspect --format '{{.NetworkSettings.IPAddress}}' "$container")
    local stacks
    stacks=$(inner_stacks)
    if [ -n "$stacks" ] && [ "$confirmed" = no ]; then
      # shellcheck disable=SC2086 # one name a word
      die "these inner containers are not test objects, and install stops them until the new container starts them again, about a minute:$(printf ' %s' $stacks). Run install --yes when that outage is fine"
    fi
  fi
  docker build --file "$tools/stack/dev/test.Dockerfile" --tag "$container" "$tools"
  if [ "$running" = yes ]; then
    returning=$(inner_restarting)
    stop_inner_daemon
    docker stop --time 60 "$container" > /dev/null
  fi
  docker rm "$container" > /dev/null 2>&1 || true
  docker run --detach --init --privileged --restart unless-stopped \
    --cgroupns=private \
    --ulimit core=1:1 \
    --log-opt max-size=10m --log-opt max-file=3 \
    --name "$container" \
    --env "MB_TEST_TOOLS=$tools" \
    --env "MB_TEST_CHECKOUTS=$checkouts" \
    --volume metrics-book-test-docker:/var/lib/docker \
    --volume metrics-book-test-cache:/home/vscode/.cache \
    --volume "$checkouts:$checkouts" \
    "$container" > /dev/null
  sync_tools
  say "$container is up; it runs mb dev clean every hour from $tools"
  # shellcheck disable=SC2086 # one argument per name
  [ -z "$returning" ] || wait_for_inner $returning
  local now
  now=$(docker inspect --format '{{.NetworkSettings.IPAddress}}' "$container")
  if [ -n "$address" ] && [ "$now" != "$address" ]; then
    die "$container was at $address on Docker's bridge and is now at $now: point whatever on the host reaches the inner stacks there, such as the demo's proxy, at $now"
  fi
}

refuse_while_running() {
  local lock
  for lock in "$checkouts"/*.lock; do
    [ -e "$lock" ] || continue
    if ! flock --nonblock "$lock" true; then
      die "a run holds $lock; $1. Wait for it to end, then retry"
    fi
  done
}

# Once, on a VM set up before the test labels: the api test stacks made then
# (Compose projects mb_api_test_*) and their networks carry no label, so
# mb dev clean never removes them, and their fixed subnets make later stacks
# fail with "Pool overlaps with other one on this address space".
migrate() {
  check_layout
  refuse_while_running "a run may be using an api test stack"
  local project network
  for project in $(docker exec "$container" docker ps --all \
    --filter label=com.docker.compose.project \
    --format '{{.Label "com.docker.compose.project"}} {{.Label "org.metrics-book.test-checkout"}}' |
    awk '$1 ~ /^mb_api_test_/ && NF == 1 { print $1 }' | sort -u); do
    say "removing the unlabelled api test stack $project"
    docker exec "$container" docker compose --project-name "$project" down --volumes --remove-orphans
  done
  for network in $(docker exec "$container" docker network ls --filter name=mb_api_test_ \
    --format '{{.Name}} {{.Label "org.metrics-book.test-checkout"}}' |
    awk 'NF == 1 { print $1 }'); do
    docker exec "$container" docker network rm "$network" > /dev/null ||
      say "kept $network: a container still uses it"
  done
  say "migrated; test-vm.sh clean removes the rest"
}

# Running inner containers that are not test objects, or that are kept:
# stacks such as the demo, which install takes down for a minute.
inner_stacks() {
  docker exec "$container" docker ps \
    --format '{{.Names}} {{.Label "org.metrics-book.test-checkout"}}{{.Label "metrics-book.api-run"}} {{.Label "docker-stack-reaper.keep"}}' |
    awk 'NF == 1 || $NF == "true" { print $1 }'
}

# The inner containers running now that the new daemon starts again by
# itself: those whose restart policy is always or unless-stopped, such as
# every service of a stack started from stack/compose.yml.
inner_restarting() {
  local ids
  ids=$(docker exec "$container" docker ps --quiet)
  [ -n "$ids" ] || return 0
  # shellcheck disable=SC2086 # one argument per id
  docker exec "$container" docker inspect \
    --format '{{.Name}} {{.HostConfig.RestartPolicy.Name}}' $ids |
    awk '$2 == "always" || $2 == "unless-stopped" { sub("^/", "", $1); print $1 }'
  # shellcheck disable=SC2086
  docker exec "$container" docker inspect \
    --format '{{.Name}} {{.HostConfig.RestartPolicy.Name}}' $ids |
    awk '$2 != "always" && $2 != "unless-stopped" { sub("^/", "", $1); print $1 }' |
    while read -r name; do say "$name has no restart policy and stays stopped"; done
}

# Stops the inner daemon the way a host shutdown would: dockerd stops each
# container with SIGTERM, so databases shut down cleanly, and a daemon
# shutdown is not a person's stop, so unless-stopped containers start again.
stop_inner_daemon() {
  say "stopping the inner Docker daemon and its containers"
  docker exec --user 0 "$container" pkill -TERM -x dockerd || true
  local waited
  for waited in $(seq 120); do
    docker exec --user 0 "$container" pgrep -x dockerd > /dev/null || return 0
    sleep 1
  done
  die "the inner daemon did not stop within $waited seconds; nothing was replaced. Read docker exec $container tail /var/log/dockerd.log"
}

# Waits until every named inner container runs again on the new daemon.
wait_for_inner() {
  local name missing waited
  for waited in $(seq 180); do
    missing=
    for name in "$@"; do
      [ "$(docker exec "$container" docker inspect --format '{{.State.Running}}' "$name" 2> /dev/null)" = true ] ||
        missing="$missing $name"
    done
    if [ -z "$missing" ]; then
      say "back up after $waited seconds: $*"
      return 0
    fi
    sleep 1
  done
  die "not running again after $waited seconds:$missing; read docker exec $container docker logs <name>"
}

json_string() {
  local text=${1//\\/\\\\}
  text=${text//\"/\\\"}
  text=${text//$'\n'/\\n}
  text=${text//$'\r'/\\r}
  text=${text//$'\t'/\\t}
  printf '"%s"' "$text"
}

# run KIND SHA COMMAND...: the run's stdout goes to check.json for a full run
# and to log.txt otherwise; its stderr goes to log.txt.
run() {
  run_kind=$1 run_sha=$2
  shift 2
  run_command="$*"
  check_layout
  [[ $run_sha =~ ^[0-9a-f]{40}$ ]] || die "$run_sha is not a full 40-character commit"
  local clone=$checkouts/$run_sha
  local lock=$checkouts/$run_sha.lock
  exec 9> "$lock"
  flock --nonblock 9 || die "another run of $run_sha, or mb dev clean removing its clone, holds $lock"

  run_started=$(date +%s)
  results=$checkouts/results/$run_sha/$run_kind-$(date -u +%Y%m%dT%H%M%SZ)
  mkdir -p "$results"
  run_status=1
  pid_file=$results/pid
  exec_pid=
  disk_before="0 0 0"
  disk_after="0 0 0"
  # From here on, however the run ends (an error, Ctrl-C, a lost ssh
  # session), finish writes the summary and the reaper removes the clone.
  trap finish EXIT
  trap 'stop_run; exit 130' INT
  trap 'stop_run; exit 143' TERM
  trap 'stop_run; exit 129' HUP
  read -r disk_before < <(disk) || disk_before="0 0 0"

  local stdout_file=$results/log.txt
  [ "$run_kind" = full ] && stdout_file=$results/check.json

  sync_tools
  reaper --if-free-below "$free_percent" --json > "$results/clean-before.json" ||
    say "the reaper refused some removals before the run: $results/clean-before.json"

  if [ ! -d "$clone" ]; then
    if git -C "$source_repository" remote get-url origin > /dev/null 2>&1; then
      git -C "$source_repository" fetch --quiet origin || say "could not fetch $source_repository; using what it has"
    fi
    git -C "$source_repository" cat-file -e "$run_sha^{commit}" 2> /dev/null ||
      die "$run_sha is not in $source_repository; push the branch, then retry"
    if ! clone_commit "$clone"; then
      rm -rf "$clone"
      die "could not clone $run_sha from $source_repository"
    fi
  fi

  # The command writes its pid, so an interrupt here stops it in the
  # container too: docker exec does not pass a signal on.
  docker exec --workdir "$clone" "$container" bash -c \
    'echo $$ > "$1"; shift; stack/dev/setup.sh > /dev/null && exec "$@"' \
    run "$pid_file" "$@" > "$stdout_file" 2>> "$results/log.txt" &
  exec_pid=$!
  run_status=0
  wait "$exec_pid" || run_status=$?
  exec_pid=
}

# The clone holds the commit under test and main, and no other ref: the
# source may keep history that is not public, and gitleaks_history scans
# every ref a clone has. mb check measures a change from the local main.
# Protocol v2 fetches a commit no ref points at; v0 and v1 refuse it unless
# the source sets uploadpack.allowAnySHA1InWant.
clone_commit() {
  local clone=$1
  git init --quiet "$clone" &&
    git -C "$clone" config remote.origin.url "$source_repository" &&
    git -C "$clone" config remote.origin.fetch +refs/heads/main:refs/remotes/origin/main &&
    git -C "$clone" -c protocol.version=2 fetch --quiet --no-tags origin \
      +refs/heads/main:refs/remotes/origin/main "$run_sha" &&
    git -C "$clone" branch --quiet main refs/remotes/origin/main &&
    git -C "$clone" checkout --quiet --detach "$run_sha"
}

# Stops the run in the container and waits for its docker exec to return.
stop_run() {
  # The kill comes first and nothing here may end the script: a lost ssh
  # session fails every write to the terminal.
  trap '' PIPE
  trap - INT TERM HUP
  if [ -n "$exec_pid" ]; then
    docker exec "$container" bash -c 'kill -TERM "$(cat "$1")"' stop "$pid_file" 2> /dev/null || true
    wait "$exec_pid" || run_status=$?
    exec_pid=
  fi
  say "stopped the run"
}

finish() {
  local exit_code=$?
  # Every step below runs even when one before it fails.
  set +e
  trap '' PIPE
  trap - EXIT INT TERM HUP
  # A run that stopped before the command started counts as failed.
  [ "$run_status" = 0 ] && [ "$exit_code" != 0 ] && run_status=$exit_code
  rm -f "$pid_file"
  run_finished=$(date +%s)
  # The lock goes first: the reaper removes only clones no run holds.
  flock --unlock 9
  read -r disk_after < <(disk) || disk_after="0 0 0"
  write_summary
  reaper --json > "$results/clean-after.json" ||
    say "the reaper kept some objects after the run: $results/clean-after.json"
  read -r disk_after < <(disk) || disk_after="0 0 0"
  write_summary
  cat "$results/summary.txt" >&2 || true
  exit "$run_status"
}

write_summary() {
  local total_before free_before percent_before total_after free_after percent_after
  read -r total_before free_before percent_before <<< "$disk_before"
  read -r total_after free_after percent_after <<< "$disk_after"
  local seconds=$((run_finished - run_started))
  {
    printf '{\n'
    printf '  "sha": "%s",\n  "kind": "%s",\n  "command": %s,\n' "$run_sha" "$run_kind" "$(json_string "$run_command")"
    printf '  "exit_code": %d,\n  "started": "%s",\n  "finished": "%s",\n' \
      "$run_status" "$(utc "$run_started")" "$(utc "$run_finished")"
    printf '  "duration_seconds": %d,\n  "results": "%s",\n' "$seconds" "$results"
    printf '  "free_disk_before": {"total_bytes": %d, "free_bytes": %d, "free_percent": %d},\n' \
      "$total_before" "$free_before" "$percent_before"
    printf '  "free_disk_after": {"total_bytes": %d, "free_bytes": %d, "free_percent": %d}\n' \
      "$total_after" "$free_after" "$percent_after"
    printf '}\n'
  } > "$results/summary.json"
  {
    printf '%s %s: exit %d after %ds\n' "$run_kind" "$run_sha" "$run_status" "$seconds"
    printf 'free disk: %d%% before, %d%% after (%d GB free of %d GB)\n' \
      "$percent_before" "$percent_after" $((free_after / 1000000000)) $((total_after / 1000000000))
    printf 'results: %s\n' "$results"
  } > "$results/summary.txt"
}

# Seconds since the epoch as UTC text, on GNU and BSD date alike.
utc() {
  date -u -d "@$1" +%Y-%m-%dT%H:%M:%SZ 2> /dev/null || date -u -r "$1" +%Y-%m-%dT%H:%M:%SZ
}

case "${1:-}" in
  install)
    case "$#:${2:-}" in
      1: | 2:--yes) ;;
      *) usage ;;
    esac
    install "${2:-}"
    ;;
  migrate)
    [ $# -eq 1 ] || usage
    migrate
    ;;
  proof)
    [ $# -ge 4 ] && [ "$3" = -- ] || usage
    sha=$2
    shift 3
    run proof "$sha" "$@"
    ;;
  full)
    [ $# -eq 2 ] || usage
    run full "$2" uv run mb check --all --e2e --json
    ;;
  clean)
    shift
    check_layout
    sync_tools
    reaper "$@"
    ;;
  *)
    usage
    ;;
esac
