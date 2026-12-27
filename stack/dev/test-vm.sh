#!/usr/bin/env bash
# A test VM's whole flow, from a host with only Docker and git: start the test
# container, run a proof or a full run of one commit in it, keep the results
# and remove what the run left. stack/dev/README.md says how to set a VM up.
#
#   stack/dev/test-vm.sh install [--yes]      build the test image, start it
#   stack/dev/test-vm.sh plan [--base REF]
#                                             from the branch's diff: the test files
#                                             to run and the proof command for them;
#                                             reads git, runs nothing, needs uv
#   stack/dev/test-vm.sh proof [--exclusive] [--minutes N] --tests SHA [--areas A] FILE...
#                                             run the named test files, and the security
#                                             tests of the areas A, such as apps/api
#                                             or apps/cli/tests/dev (plan prints both);
#                                             --workers N after SHA runs N tests at once
#                                             (default 2, which fits one slot)
#   stack/dev/test-vm.sh proof [--exclusive] [--minutes N] [--stdin] SHA -- CMD...
#                                             run CMD in a clone of SHA, stopped
#                                             after N minutes (1 to 60, default 10)
#                                             counted from when it gets its slot;
#                                             name the test files in CMD; --stdin
#                                             gives CMD this script's standard
#                                             input, for a key no file or command
#                                             line may hold
#   stack/dev/test-vm.sh full [--exclusive] SHA
#                                             mb check --all --e2e --json
#   stack/dev/test-vm.sh release [--exclusive] SHA
#                                             the same, with the checks and tests
#                                             a full run leaves out; only when a
#                                             maintainer asks, as a tag needs only
#                                             what AGENTS.md's rule 6 lists
#   stack/dev/test-vm.sh clean [OPTIONS]      mb dev clean, e.g. --dry-run --json
#   stack/dev/test-vm.sh pause [--wait] [REASON]
#                                             hold new runs; --wait for the running ones
#   stack/dev/test-vm.sh resume               let held runs go on
#   stack/dev/test-vm.sh migrate              once: remove pre-label test objects
#
# A timing quoted in a pull request comes only from an --exclusive run, or,
# for a timing taken outside the test container, from a paused host.
# Started as root, every command runs as the owner of the checkouts folder.
#
# A run takes one of the host's slots first, or waits for one in the order the
# runs asked, and holds it until it exits. The host's size sets the number:
# one slot for every 5 CPUs and 15 GiB, so a 16-core, 64 GB VM runs three and
# a 12-core, 32 GB VM two. While a stack's jobs on the host are running, new
# runs get MB_TEST_BUSY_SLOTS of them. --exclusive takes every slot, for a
# measurement that must have the host to itself. The test container may use
# every CPU at the lowest CPU weight, so the host's other containers come
# first, and the host's memory less a reserve for them; the slots share that.
# While the host is paused, as for a measurement outside the test container,
# runs already going finish and new ones wait in order until it resumes.
#
# Every run keeps results/<sha>/<kind>-<time>/ under the checkouts folder:
# summary.json and summary.txt (exit code, duration, whether a proof hit its
# time limit, free disk before and after), log.txt, check.json for a full or release run, and the reaper's
# clean-*.json.
# The clone goes once the run ends, however it ends, with every Docker object
# labelled with it. Before a run, when Docker's disk has less than
# MB_TEST_FREE_PERCENT free, the reaper removes stale test objects first.
#
# Settings, all optional:
#   MB_TEST_CHECKOUTS     the clones' folder, mounted at the same path (the
#                         installed test container's, else the folder that
#                         holds this script's checkout)
#   MB_TEST_SOURCE        the repository commits are cloned from (the mirror
#                         this script's checkout was cloned from, else
#                         /srv/mb.git)
#   MB_TEST_CONTAINER     the test container's name (metrics-book-test)
#   MB_TEST_FREE_PERCENT  clean first below this much free disk (20)
#   MB_TEST_SLOTS         how many runs may go at once (from the host's size)
#   MB_TEST_BUSY_SLOTS    how many runs may go at once while a stack's jobs
#                         run on the host (1)
#   MB_TEST_BUSY_CPUS     the CPUs the host's jobs containers use, together,
#                         that count as their jobs running (1)
#   MB_TEST_CGROUP_ROOT   where the host's cgroups are (/sys/fs/cgroup)
#   MB_TEST_RESERVE_GIB   the memory the test container leaves the host (from
#                         the host's other containers)
#   MB_TEST_RESERVE_CPUS  CPUs the test container may not use at all (none)
#   MB_CHECK_CPUS         passed on to mb check in the container when set, to
#                         run a full gate below the host's default budget
set -euo pipefail

container=${MB_TEST_CONTAINER:-metrics-book-test}
free_percent=${MB_TEST_FREE_PERCENT:-20}
# The checkout this script is in. The container runs mb dev clean from it, so
# it lives under the checkouts folder, where the container sees it.
tools=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd -P)
# plan reads the diff of the checkout it is run in and needs no queue or Docker.
if [ "${1:-}" = plan ]; then
  shift
  command -v uv > /dev/null || {
    printf 'test-vm: plan needs uv, which the repository uses for every command\n' >&2
    exit 1
  }
  exec uv run --frozen python "$tools/apps/cli/scripts/proof_plan.py" "$@"
fi
# The mirror commits are cloned from: the one this script's checkout was
# cloned from (stack/dev/README.md), so a run on any VM needs no setting.
# Root's git refuses the owner's checkout; the owner's run reads it again.
tools_origin=$(git -C "$tools" remote get-url origin 2> /dev/null) || tools_origin=''
[ -d "$tools_origin" ] || tools_origin=/srv/mb.git
source_repository=${MB_TEST_SOURCE:-$tools_origin}

# A folder as the kernel sees it: no trailing slash, and its links resolved
# when it exists.
real_path() {
  local path=${1%/}
  if [ -d "${path:-/}" ]; then
    (cd "${path:-/}" && pwd -P)
  else
    echo "${path:-/}"
  fi
}

# The folder the installed test container's runs use, from its environment;
# empty when there is no container. A pause or a run with another folder
# would go to a queue no run waits on, so this is the default, then the
# folder this script's checkout is in. Only Docker's "No such object" means
# there is no container; any other failure is kept for check_queue to refuse.
installed_checkouts='' installed_error=''
if installed_env=$(docker inspect --type container \
  --format '{{range .Config.Env}}{{println .}}{{end}}' "$container" 2>&1 < /dev/null); then
  installed_checkouts=$(sed -n 's/^MB_TEST_CHECKOUTS=//p' <<< "$installed_env" | head -n 1)
else
  case "$installed_env" in
    *[Nn]"o such object"* | *[Nn]"o such container"*) ;;
    *) installed_error=${installed_env:-docker inspect failed} ;;
  esac
fi
[ -z "$installed_checkouts" ] || installed_checkouts=$(real_path "$installed_checkouts")
checkouts=$(real_path "${MB_TEST_CHECKOUTS:-${installed_checkouts:-$(dirname "$tools")}}")

# Never fails: a hung-up terminal must not stop the cleanup after a run.
say() {
  printf 'test-vm: %s\n' "$*" >&2 || true
}

die() {
  say "$*"
  exit 1
}

usage() {
  sed -n '6,34p' "${BASH_SOURCE[0]}" | sed 's/^# *//' >&2
  exit 2
}

check_layout() {
  case "$tools/" in
    "${checkouts%/}"/*) ;;
    *) die "this checkout ($tools) must be under $checkouts, where the test container sees it; clone it there (stack/dev/README.md)" ;;
  esac
}

# Runs, pauses, resumes and cleans act on the installed test container's
# folder: its queue and its clones. Another folder holds no run here. Only
# install may move the container to another folder.
check_queue() {
  [ -z "$installed_error" ] ||
    die "cannot read which folder the test container uses, so nothing changed: $(head -c 300 <<< "$installed_error")"
  check_layout
  [ -z "$installed_checkouts" ] || [ "$installed_checkouts" = "$checkouts" ] ||
    die "the test container uses $installed_checkouts, not $checkouts; unset MB_TEST_CHECKOUTS or set it to $installed_checkouts, or move the container with test-vm.sh install"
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
  # Every slot, held until install ends: a run in the container would stop
  # with it, and the runs queued for a slot wait and start on the new one.
  hold_slots
  local state running=no returning='' address='' pinned=''
  # Only Docker's "No such object" means there is no container; any other
  # failure, such as an unreachable daemon, stops install before it changes
  # anything. stderr stays apart: a CLI warning there must not change state.
  local errors failure
  errors=$(mktemp)
  if ! state=$(docker inspect --format '{{.State.Running}}' "$container" 2> "$errors"); then
    failure=$(cat "$errors")
    rm -f "$errors"
    case $failure in
      *[Nn]"o such object"* | *[Nn]"o such container"*) state=absent ;;
      *) die "cannot inspect $container, so install changed nothing: $failure" ;;
    esac
  fi
  rm -f "$errors"
  case $state in
    true | false | absent) ;;
    *) die "docker inspect said '$state' for $container, not true or false, so install changed nothing" ;;
  esac
  if [ "$state" != absent ]; then
    # docker inspect reads a stopped container too: its data must be on the
    # volume either way, or docker rm takes every inner image and volume.
    local data
    data=$(docker inspect --format '{{range .Mounts}}{{if eq .Destination "/var/lib/docker"}}{{.Name}}{{end}}{{end}}' "$container")
    [ "$data" = metrics-book-test-docker ] ||
      die "$container keeps its Docker data on '${data:-no volume}', not metrics-book-test-docker; replacing it would lose every inner image, container and volume. Move the data to that volume first"
  fi
  if [ "$state" = false ] && [ "$confirmed" = no ]; then
    die "$container exists but is stopped, so install cannot look inside it: it cannot check the inner stacks' bind mounts or which of them publish on its address. Start it with docker start $container and run install again, or run install --yes to replace it unchecked"
  fi
  if [ "$state" = true ]; then
    running=yes
    local lost
    lost=$(lost_binds) || die "cannot list the inner containers' bind mounts; nothing was stopped"
    # shellcheck disable=SC2086 # one container:path a word
    [ -z "$lost" ] ||
      die "these inner containers bind-mount paths that live only in $container's own file system, which docker rm deletes:$(printf ' %s' $lost). Move each under $checkouts, /var/lib/docker or /home/vscode/.cache, which the new container mounts again, then retry; nothing was stopped"
    address=$(bridge_address)
    [ -n "$address" ] ||
      die "$container has no address on Docker's bridge network; install compares it before and after to catch a move, so it stops nothing without one"
    pinned=$(published_on "$address") || die "cannot list the inner containers' published ports; nothing was stopped"
    local stacks
    stacks=$(inner_stacks) || die "cannot list the inner containers; nothing was stopped"
    if [ -n "$stacks" ] && [ "$confirmed" = no ]; then
      # shellcheck disable=SC2086 # one name a word
      die "these inner containers are not test objects, and install stops them until the new container starts them again, about a minute:$(printf ' %s' $stacks). Run install --yes when that outage is fine"
    fi
    say "$container is at $address on Docker's bridge. install tells you if the new container gets another address; it cannot keep the old one"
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
  wait_for_entrypoint
  if [ -n "$address" ]; then
    local now
    now=$(bridge_address)
    if [ "$now" != "$address" ]; then
      local stay=''
      # shellcheck disable=SC2086 # one name a word
      [ -z "$pinned" ] || stay=" These inner containers publish ports on $address and stay down until their stack publishes on the new address:$(printf ' %s' $pinned)."
      say "$container was at $address on Docker's bridge and is now at ${now:-no address}: point whatever on the host reaches the inner stacks, such as the demo's proxy, at the new address.$stay The other inner containers start again by themselves"
      sync_tools || say "uv sync in $tools failed too; run install again once the address is settled"
      exit 1
    fi
  fi
  sync_tools
  say "$container is up; it runs mb dev clean every hour from $tools"
  # shellcheck disable=SC2086 # one argument per name
  [ -z "$returning" ] || wait_for_inner $returning
}

# The container's address on Docker's default bridge, or nothing.
bridge_address() {
  docker inspect --format '{{with index .NetworkSettings.Networks "bridge"}}{{.IPAddress}}{{end}}' "$container"
}

# Inner containers that publish a port on ADDRESS, the test container's own
# address: they cannot start on a container that has another one.
published_on() {
  local ids
  ids=$(docker exec "$container" docker ps --all --quiet) || return 1
  [ -n "$ids" ] || return 0
  # shellcheck disable=SC2086 # one argument per id
  docker exec "$container" docker inspect --format \
    '{{.Name}}{{range $port, $bindings := .HostConfig.PortBindings}}{{range $bindings}} {{.HostIp}}{{end}}{{end}}' \
    $ids |
    awk -v address="$1" '{
      for (field = 2; field <= NF; field++)
        if ($field == address) { name = $1; sub("^/", "", name); print name; next }
    }'
}

# Bind mounts of inner containers that read a path the new container does not
# get back, as "<container>:<path>". Paths under /var/lib/docker, the cache and
# the checkouts folder survive, and so do device files such as /dev/null, which
# stack/compose.yml binds for a key file that is not set; /dev/shm and
# /dev/mqueue are the container's own. Anything else lives in the old
# container's own file system and goes with docker rm. Test objects are left
# out: the reaper removes them anyway.
lost_binds() {
  local ids
  ids=$(docker exec "$container" docker ps --all --quiet) || return 1
  [ -n "$ids" ] || return 0
  # shellcheck disable=SC2086 # one argument per id
  docker exec "$container" docker inspect --format \
    '{{.Name}}{{"\t"}}{{index .Config.Labels "org.metrics-book.test-checkout"}}{{index .Config.Labels "metrics-book.api-run"}}{{"\t"}}{{index .Config.Labels "docker-stack-reaper.keep"}}{{range .Mounts}}{{if eq .Type "bind"}}{{"\t"}}{{.Source}}{{end}}{{end}}' \
    $ids |
    awk -F '\t' -v checkouts="$checkouts" '
      BEGIN {
        count = 3
        roots[1] = "/var/lib/docker"
        roots[2] = "/home/vscode/.cache"
        roots[3] = checkouts
      }
      $2 != "" && $3 != "true" { next }
      {
        name = $1
        sub("^/", "", name)
        for (field = 4; field <= NF; field++) {
          safe = index($field, "/dev/") == 1 && $field !~ /^\/dev\/(shm|mqueue)(\/|$)/
          for (root = 1; root <= count; root++)
            if ($field == roots[root] || index($field, roots[root] "/") == 1) safe = 1
          if (!safe) print name ":" $field
        }
      }'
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

# Takes every slot without waiting, or refuses: install replaces the container
# only while no run is in it. A run queued for a slot is not in it yet, though
# it holds its commit's lock, so a paused queue lets install go on.
hold_slots() {
  local dir=$checkouts/slots file fd files slots
  mkdir -p "$dir"
  # On a line of its own, so a count it cannot work out stops install.
  slots=$(slot_count)
  mapfile -t files < <(slot_files "$dir" "$slots")
  for file in "${files[@]}"; do
    exec {fd}> "$file"
    flock --nonblock "$fd" ||
      die "a run holds ${file##*/}; replacing the container would stop it. test-vm.sh pause --wait holds new runs until the running ones end; run install then, and resume"
  done
}

# One slot for every 5 CPUs and 15 GiB Docker has, the smaller of the two, at
# least one: what one proof's test workers and stacks use with room to spare.
# Three runs at once on a 64 GB VM used 25 GiB in all, about 8 a run.
# MB_TEST_SLOTS sets the number instead.
slot_count() {
  if [ -n "${MB_TEST_SLOTS:-}" ]; then
    [[ $MB_TEST_SLOTS =~ ^[1-9][0-9]*$ ]] || die "MB_TEST_SLOTS must be a whole number from 1, not $MB_TEST_SLOTS"
    echo "$MB_TEST_SLOTS"
    return
  fi
  local cpus bytes
  read -r cpus bytes < <(docker info --format '{{.NCPU}} {{.MemTotal}}') ||
    die "docker cannot say how many CPUs and how much memory the host has; set MB_TEST_SLOTS"
  [[ $cpus =~ ^[0-9]+$ && $bytes =~ ^[0-9]+$ ]] ||
    die "docker reported $cpus CPUs and $bytes bytes; set MB_TEST_SLOTS"
  local by_cpus=$((cpus / 5)) by_memory=$((bytes / (15 * 1024 * 1024 * 1024)))
  local slots=$((by_cpus < by_memory ? by_cpus : by_memory))
  echo $((slots < 1 ? 1 : slots))
}

# The slot locks that make up the whole host: 1 to slots, and any higher one
# a run started under another slot count may still hold.
slot_files() {
  local dir=$1 slots=$2 slot file
  for ((slot = 1; slot <= slots; slot++)); do
    echo "$dir/slot-$slot.lock"
  done
  for file in "$dir"/slot-*.lock; do
    [ -e "$file" ] || continue
    slot=${file##*/slot-}
    slot=${slot%.lock}
    [[ $slot =~ ^[0-9]+$ ]] && [ "$slot" -gt "$slots" ] && echo "$file"
  done
  return 0
}

# The CPU time every jobs container of a Compose stack on the host has used,
# one "id microseconds" line each, read from its cgroup v2 under the systemd
# or the cgroupfs driver. The test container's own stacks, the demo's too,
# run in its inner daemon and are not listed here. A jobs container whose
# CPU time cannot be read, or a listing that fails, is said once a run: the
# host then counts as quiet unless an earlier mark says otherwise.
jobs_unread=
jobs_cpu() {
  local root=${MB_TEST_CGROUP_ROOT:-/sys/fs/cgroup} ids id file usage found
  if ! ids=$(docker ps --no-trunc --quiet --filter label=com.docker.compose.service=jobs); then
    [ -n "$jobs_unread" ] || say "docker could not list the host's jobs containers, so their jobs count as not running"
    jobs_unread=1
    return 0
  fi
  for id in $ids; do
    found=
    for file in "$root/system.slice/docker-$id.scope/cpu.stat" "$root/docker/$id/cpu.stat"; do
      [ -r "$file" ] || continue
      usage=$(awk '$1 == "usage_usec" { print $2 }' "$file")
      [[ $usage =~ ^[0-9]+$ ]] && echo "$id $usage" && found=1
      break
    done
    if [ -z "$found" ] && [ -z "$jobs_unread" ]; then
      say "jobs container $id has no readable usage_usec in a cgroup v2 cpu.stat under $root, so its jobs count as not running"
      jobs_unread=1
    fi
  done
  return 0
}

# Whether a stack's jobs on the host are running: its jobs containers used
# MB_TEST_BUSY_CPUS or more between two samples at least 5 seconds apart, or
# did within the last 10 minutes, which bridges the quiet moments between a
# chain's jobs. The last sample and the busy mark live in the slots folder;
# the caller holds the queue lock, so a pause or a new run waits on it while
# a sample is taken. A sample older than a minute, or from a clock now set
# back, says nothing about now, so a new one is taken 5 seconds after a
# fresh first one, when the host has a jobs container to sample.
host_busy() {
  local dir=$1 busy_milli=$((${MB_TEST_BUSY_CPUS:-1} * 1000))
  local now taken=0 id usage delta=0 until
  local -A before=()
  now=$(date +%s)
  if [ -f "$dir/jobs-cpu" ]; then
    {
      read -r taken || true
      while read -r id usage; do before[$id]=$usage; done
    } < "$dir/jobs-cpu"
    [[ $taken =~ ^[0-9]+$ ]] || taken=0
  fi
  if [ $((now - taken)) -gt 60 ] || [ "$now" -lt "$taken" ]; then
    jobs_cpu > "$dir/jobs-cpu.new"
    before=()
    while read -r id usage; do before[$id]=$usage; done < "$dir/jobs-cpu.new"
    taken=$now
    if [ "${#before[@]}" -gt 0 ]; then
      sleep 5
      now=$(date +%s)
    else
      # No jobs container to sample: only an earlier mark can say busy.
      {
        echo "$now"
        cat "$dir/jobs-cpu.new"
      } > "$dir/jobs-cpu"
      rm -f "$dir/jobs-cpu.new"
    fi
  fi
  if [ $((now - taken)) -ge 5 ]; then
    {
      echo "$now"
      jobs_cpu
    } > "$dir/jobs-cpu.new"
    while read -r id usage; do
      [ -n "${before[$id]:-}" ] && [ "$usage" -ge "${before[$id]}" ] &&
        delta=$((delta + usage - before[$id]))
    done < <(tail -n +2 "$dir/jobs-cpu.new")
    mv "$dir/jobs-cpu.new" "$dir/jobs-cpu"
    [ $((delta / 1000 / (now - taken))) -ge "$busy_milli" ] &&
      echo $((now + 600)) > "$dir/jobs-busy"
  fi
  until=$(cat "$dir/jobs-busy" 2> /dev/null || echo 0)
  # A mark more than 10 minutes ahead is from a clock since set back.
  [[ $until =~ ^[0-9]+$ ]] && [ "$now" -lt "$until" ] && [ "$until" -le $((now + 600)) ]
}

# Takes a free slot on fd 7, or with exclusive=1 every slot, held until the
# script exits, however it exits: the kernel drops a lock with its last open
# file, so a killed run frees its slot once the docker exec it started has
# ended too. Runs wait in the order they asked: each holds a numbered ticket,
# only the first living ticket takes a slot, and a ticket whose run died
# holds no lock and is dropped. An exclusive run at the head of the queue
# takes all slots at once or none, so the runs behind it wait until the ones
# running end. While the paused file exists, whatever it holds, the head of
# the queue waits; it checks the file under the queue lock, as pause writes it.
# While a stack's jobs on the host are running (host_busy), the head of the
# queue takes a slot only while fewer than MB_TEST_BUSY_SLOTS are held; runs
# already going keep theirs. An exclusive run waits for the jobs to end, as
# a timing taken beside them would read their load.
take_slot() {
  local slots=$1 exclusive=$2 dir=$checkouts/slots
  local busy_slots=${MB_TEST_BUSY_SLOTS:-1} open busy limit held_count
  mkdir -p "$dir/queue"
  exec 6> "$dir/queue.lock"
  flock 6
  local number ticket
  number=$(cat "$dir/next" 2> /dev/null || echo 0)
  [[ $number =~ ^[0-9]+$ ]] || number=0
  echo $((number + 1)) > "$dir/next"
  printf -v ticket '%s/queue/%012d' "$dir" "$number"
  exec 8> "$ticket"
  flock 8
  local said='' ahead other slot fd held reason file files
  [[ $busy_slots =~ ^[1-9][0-9]*$ ]] || die "MB_TEST_BUSY_SLOTS must be a whole number from 1, not $busy_slots"
  [[ ${MB_TEST_BUSY_CPUS:-1} =~ ^[1-9][0-9]*$ ]] ||
    die "MB_TEST_BUSY_CPUS must be a whole number from 1, not $MB_TEST_BUSY_CPUS"
  while :; do
    ahead=0
    for other in "$dir"/queue/*; do
      [ "$other" = "$ticket" ] && break
      if flock --nonblock "$other" true; then
        rm -f "$other"
      else
        ahead=$((ahead + 1))
      fi
    done
    reason='' busy='' run_jobs_busy=false
    if [ -e "$dir/paused" ]; then
      reason=$(head -c 300 "$dir/paused" 2> /dev/null || true)
      reason=${reason:-paused}
    fi
    if [ "$ahead" = 0 ] && [ -z "$reason" ] && [ "$exclusive" = 1 ] && host_busy "$dir"; then
      busy=1
    elif [ "$ahead" = 0 ] && [ -z "$reason" ] && [ "$exclusive" = 1 ]; then
      held=()
      mapfile -t files < <(slot_files "$dir" "$slots")
      for file in "${files[@]}"; do
        exec {fd}> "$file"
        if ! flock --nonblock "$fd"; then
          exec {fd}>&-
          break
        fi
        held+=("$fd")
      done
      if [ "${#held[@]}" = "${#files[@]}" ]; then
        slot_fds=("${held[@]}")
        rm -f "$ticket"
        exec 8>&- 6>&-
        say "took all $slots test slots"
        return
      fi
      for fd in "${held[@]}"; do
        exec {fd}>&-
      done
    elif [ "$ahead" = 0 ] && [ -z "$reason" ]; then
      open=$slots busy='' limit=$slots
      host_busy "$dir" && run_jobs_busy=true
      if [ "$busy_slots" -lt "$slots" ] && [ "$run_jobs_busy" = true ]; then
        open=$busy_slots busy=1 held_count=0
        mapfile -t files < <(slot_files "$dir" "$slots")
        for file in "${files[@]}"; do
          [ ! -e "$file" ] || flock --nonblock "$file" true ||
            held_count=$((held_count + 1))
        done
        [ "$held_count" -lt "$open" ] || limit=0
      fi
      for ((slot = 1; slot <= limit; slot++)); do
        exec 7> "$dir/slot-$slot.lock"
        if flock --nonblock 7; then
          slot_fds=(7)
          rm -f "$ticket"
          exec 8>&- 6>&-
          if [ -n "$busy" ]; then
            say "took test slot $slot of $slots; the host's jobs are running, so $open may run at once"
          else
            say "took test slot $slot of $slots"
          fi
          return
        fi
        exec 7>&-
      done
    fi
    exec 6>&-
    if [ "$said" != "$ahead:$reason:${busy:-}" ]; then
      if [ -n "$reason" ]; then
        say "test runs are paused ($reason) until test-vm.sh resume: number $((ahead + 1)) in the queue"
      elif [ "$exclusive" = 1 ] && [ "$ahead" = 0 ] && [ -n "${busy:-}" ]; then
        say "the host's jobs are running, so this exclusive run waits until 10 minutes after they end: first in the queue"
      elif [ "$exclusive" = 1 ] && [ "$ahead" = 0 ]; then
        say "waiting for all $slots test slots to be free: first in the queue"
      elif [ -n "${busy:-}" ] && [ "$ahead" = 0 ]; then
        say "the host's jobs are running, so $open of $slots test slots may be used until 10 minutes after they end: first in the queue"
      else
        say "waiting for one of $slots test slots: number $((ahead + 1)) in the queue"
      fi
      said=$ahead:$reason:${busy:-}
    fi
    sleep 1
    exec 6> "$dir/queue.lock"
    flock 6
  done
}

# Sets the test container's share of the host before each run, so the runs in
# its slots share it. CPU: every CPU, at the lowest CPU weight (--cpu-shares 2
# is cpu.weight 1), so the host's other containers get the CPU they ask for
# first and the tests the rest. A hard cap of 8 of 16 CPUs cost readers of a
# live stack beside a full load as much as this does, and gave the tests half
# the CPU. MB_TEST_RESERVE_CPUS keeps that many CPUs from the tests outright.
# Memory: the host less a reserve for its other containers, their own memory
# limits bounded to half the host, and at least 2 GiB for the host itself;
# MB_TEST_RESERVE_GIB sets it instead, still leaving the test container 2 GiB.
# Memory goes down
# only while what the container cannot give back, its anonymous and shared
# memory, is below the new cap: the kernel drops page cache to fit, and no
# running test is killed for it. Above it the container keeps the memory cap
# it has. A run never starts above its share: if the caps cannot be set, it
# goes on only under caps the container already has that fit the share, and
# refuses when they are higher or unset, or without the lowest CPU weight, as
# on a recreated container.
share_host() {
  local slots=$1 exclusive=$2 cpus bytes
  read -r cpus bytes < <(docker info --format '{{.NCPU}} {{.MemTotal}}') ||
    die "docker cannot say how many CPUs and how much memory the host has"
  local gib=$((1024 * 1024 * 1024))
  local host_milli=$((cpus * 1000)) reserve_milli=0 reserve_bytes=0
  local ids name memory
  ids=$(docker ps --quiet)
  # shellcheck disable=SC2086 # one argument per container id
  while read -r name memory; do
    [ "$name" = "/$container" ] && continue
    reserve_bytes=$((reserve_bytes + memory))
  done < <([ -z "$ids" ] || docker inspect --format '{{.Name}} {{.HostConfig.Memory}}' $ids)
  reserve_bytes=$((reserve_bytes > bytes / 2 ? bytes / 2 : reserve_bytes))
  if [ -n "${MB_TEST_RESERVE_CPUS:-}" ]; then
    [[ $MB_TEST_RESERVE_CPUS =~ ^[0-9]+$ ]] || die "MB_TEST_RESERVE_CPUS must be a whole number, not $MB_TEST_RESERVE_CPUS"
    reserve_milli=$((MB_TEST_RESERVE_CPUS * 1000))
  fi
  if [ -n "${MB_TEST_RESERVE_GIB:-}" ]; then
    [[ $MB_TEST_RESERVE_GIB =~ ^[0-9]+$ ]] || die "MB_TEST_RESERVE_GIB must be a whole number, not $MB_TEST_RESERVE_GIB"
    reserve_bytes=$((MB_TEST_RESERVE_GIB * gib))
  fi
  reserve_bytes=$((reserve_bytes < 2 * gib ? 2 * gib : reserve_bytes))
  local test_milli=$((host_milli - reserve_milli)) test_bytes=$((bytes - reserve_bytes))
  [ "$test_milli" -ge 1000 ] && [ "$test_bytes" -ge $((2 * gib)) ] ||
    die "a reserve of $((reserve_milli / 1000)) CPUs and $((reserve_bytes / gib)) GiB leaves the test container less than 1 CPU and 2 GiB of $cpus CPUs and $((bytes / gib)) GiB"
  local limits=(--cpus "$((test_milli / 1000)).$(printf '%03d' $((test_milli % 1000)))" --cpu-shares 2)
  local used held
  used=$(docker exec "$container" awk '$1 == "anon" || $1 == "shmem" { sum += $2 } END { printf "%.0f\n", sum }' \
    /sys/fs/cgroup/memory.stat 2> /dev/null) || used=
  if [[ $used =~ ^[0-9]+$ ]] && [ "$used" -lt "$test_bytes" ]; then
    limits+=(--memory "$test_bytes" --memory-swap "$test_bytes")
  else
    held=$(docker inspect --format '{{.HostConfig.Memory}}' "$container") || held=
    [[ $held =~ ^[1-9][0-9]*$ ]] ||
      die "the test container holds ${used:-an unknown amount of} bytes it cannot give back, not less than its share of $test_bytes, and has no memory cap to keep; wait for its runs to end, then retry"
    say "the test container keeps its memory cap of $held bytes: it holds ${used:-an unknown amount of} bytes it cannot give back, not less than its share of $test_bytes"
  fi
  if ! docker update "${limits[@]}" "$container" > /dev/null; then
    local held_nano held_quota held_period held_bytes held_shares held_milli=0
    read -r held_nano held_quota held_period held_bytes held_shares < <(docker inspect --format \
      '{{.HostConfig.NanoCpus}} {{.HostConfig.CpuQuota}} {{.HostConfig.CpuPeriod}} {{.HostConfig.Memory}} {{.HostConfig.CpuShares}}' \
      "$container") || die "could not cap $container at its share of the host, nor read its caps; refusing to run uncapped"
    if [ "$held_nano" -gt 0 ]; then
      held_milli=$((held_nano / 1000000))
    elif [ "$held_quota" -gt 0 ] && [ "$held_period" -gt 0 ]; then
      held_milli=$((held_quota * 1000 / held_period))
    fi
    [ "$held_milli" -gt 0 ] && [ "$held_milli" -le "$test_milli" ] &&
      [ "$held_bytes" -gt 0 ] && [ "$held_bytes" -le "$test_bytes" ] &&
      [ "${held_shares:-0}" = 2 ] ||
      die "could not cap $container at its share of ${limits[1]} CPUs at CPU shares 2 and $test_bytes bytes, and its current caps ($held_milli thousandths of a CPU at CPU shares ${held_shares:-0}, $held_bytes bytes; 0 is none) do not fit it; refusing the run"
    say "could not cap $container at its share; its current caps of $held_milli thousandths of a CPU at CPU shares 2 and $held_bytes bytes fit it, so the run goes on under them"
    return
  fi
  if [ "$exclusive" = 1 ]; then
    say "the test container gets ${limits[1]} of $cpus CPUs at the lowest CPU weight, behind the host's other containers, and $((test_bytes / gib)) GiB of $((bytes / gib)) GiB, all of it for this exclusive run"
    return
  fi
  say "the test container gets ${limits[1]} of $cpus CPUs at the lowest CPU weight, behind the host's other containers, and $((test_bytes / gib)) GiB of $((bytes / gib)) GiB: $((test_bytes / slots / gib)) GiB for each of $slots slots"
}

# Once, on a VM set up before the test labels: test objects made then carry
# no test label, so mb dev clean never removes them. Among them:
# - the api's Compose projects mb_api_test_*, whose fixed subnets make later
#   stacks fail with "Pool overlaps with other one on this address space";
# - the api fixtures: warm anfra, Cerbos and VictoriaMetrics carry only
#   metrics-book.api-run, and anfra's seed container and the connection
#   recovery test's container and network carry nothing;
# - the Python test layer's stacks: mb_e2e_*, mb_runner_test_*, the preview
#   stacks preview_<32 hex>_gw*, mb_p12_* and mb-<commit>-gw<n>-*.
# A run on the older scripts takes no lock and makes the same names today,
# so only objects created more than six hours ago go.
migrate() {
  check_queue
  refuse_while_running "a run may be using an api test object"
  local cutoff ids listing name
  # Seconds since the epoch; every creation time is converted to the same.
  cutoff=$(($(date +%s) - 6 * 3600))
  ids=$(inner ps --all --quiet) || die "cannot list the inner containers; nothing was migrated"
  if [ -n "$ids" ]; then
    # shellcheck disable=SC2086 # one argument per id
    listing=$(inner inspect --format '{{.Name}}{{"\t"}}{{.Created}}{{"\t"}}{{index .Config.Labels "org.metrics-book.test-checkout"}}{{"\t"}}{{index .Config.Labels "metrics-book.api-run"}}{{"\t"}}{{index .Config.Labels "com.docker.compose.project"}}{{"\t"}}{{index .Config.Labels "docker-stack-reaper.keep"}}' $ids) ||
      die "cannot read the inner containers; nothing was migrated"
    # An api test stack goes whole, once its newest container is old enough
    # and none of its containers, volumes or networks is kept: compose down
    # --volumes removes all three.
    local kept kept_networks
    kept=$(inner volume ls --filter label=docker-stack-reaper.keep=true --format '{{.Label "com.docker.compose.project"}}') ||
      die "cannot list the kept inner volumes; nothing was migrated"
    kept_networks=$(inner network ls --filter label=docker-stack-reaper.keep=true --format '{{.Label "com.docker.compose.project"}}') ||
      die "cannot list the kept inner networks; nothing was migrated"
    kept="$kept $kept_networks"
    for name in $(printf '%s\n' "$listing" | awk -F '\t' -v cutoff="$cutoff" -v kept="${kept//$'\n'/ }" "$leftover_awk"'
      BEGIN { split(kept, names, " "); for (each in names) young[names[each]] = 1 }
      $3 == "" && $5 ~ /^mb_api_test_/ {
        seen[$5] = 1
        if ($6 == "true" || !old($2)) young[$5] = 1
      }
      END { for (project in seen) if (!(project in young)) print project }' | sort); do
      say "removing the unlabelled api test stack $name"
      inner compose --project-name "$name" down --volumes --remove-orphans
    done
    for name in $(printf '%s\n' "$listing" | awk -F '\t' -v cutoff="$cutoff" "$leftover_awk"'
      $3 == "" && $6 != "true" && $5 !~ /^mb_api_test_/ && old($2) && ($4 != "" || leftover(name($1)) || name($1) ~ /^mb_anfra_.*-seed$/) { print name($1) }'); do
      say "removing the unlabelled test container $name"
      inner rm --force --volumes "$name" > /dev/null
    done
  fi
  ids=$(inner volume ls --quiet --filter dangling=true) ||
    die "cannot list the inner volumes; nothing more was migrated"
  if [ -n "$ids" ]; then
    # CreatedAt carries the daemon's own offset, such as +01:00; old() reads it.
    # shellcheck disable=SC2086 # one argument per name
    listing=$(inner volume inspect --format '{{.Name}}{{"\t"}}{{.CreatedAt}}{{"\t"}}{{index .Labels "org.metrics-book.test-checkout"}}{{"\t"}}{{index .Labels "docker-stack-reaper.keep"}}' $ids) ||
      die "cannot read the inner volumes; nothing more was migrated"
    for name in $(printf '%s\n' "$listing" | awk -F '\t' -v cutoff="$cutoff" "$leftover_awk"'
      $3 == "" && $4 != "true" && old($2) && ($1 ~ /^(mb_api_test_|mb_anfra_)/ || leftover($1)) { print $1 }'); do
      inner volume rm "$name" > /dev/null || say "kept the volume $name: a container still uses it"
    done
  fi
  ids=$(inner network ls --quiet) || die "cannot list the inner networks; nothing more was migrated"
  # A network's .Created prints as Go's time.Time ("2006-01-02 15:04:05 +0000
  # UTC"), not RFC 3339, so it is formatted here.
  # shellcheck disable=SC2086 # one argument per id
  listing=$(inner network inspect --format '{{.Name}}{{"\t"}}{{.Created.UTC.Format "2006-01-02T15:04:05Z"}}{{"\t"}}{{index .Labels "org.metrics-book.test-checkout"}}{{"\t"}}{{index .Labels "docker-stack-reaper.keep"}}' $ids) ||
    die "cannot read the inner networks; nothing more was migrated"
  for name in $(printf '%s\n' "$listing" | awk -F '\t' -v cutoff="$cutoff" "$leftover_awk"'
    $3 == "" && $4 != "true" && old($2) && ($1 ~ /^(mb_api_test_|mb-.*-connection-)/ || leftover($1)) { print $1 }'); do
    inner network rm "$name" > /dev/null || say "kept the network $name: a container still uses it"
  done
  say "migrated; test-vm.sh clean removes the rest"
}

# awk functions for migrate. old(created) converts an RFC 3339 time with
# any offset (Z, +01:00) to seconds since the epoch and compares it with the
# cutoff; a time it cannot read counts as young, so its object stays.
# leftover(name) matches the pre-label test stacks' names. Hex runs are
# spelled out, and no gawk function is used: older mawk has neither.
leftover_awk='
  function old(created,  seconds) { seconds = epoch(created); return seconds >= 0 && seconds < cutoff }
  function epoch(time,  year, month, rest, offset, era, years, days) {
    if (time !~ /^[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9]/) return -1
    year = substr(time, 1, 4) + 0
    month = substr(time, 6, 2) + 0
    rest = substr(time, 20)
    sub(/^[.][0-9]+/, "", rest)
    if (rest == "Z") offset = 0
    else if (rest ~ /^[+-][0-9][0-9]:[0-9][0-9]$/) {
      offset = substr(rest, 2, 2) * 3600 + substr(rest, 5, 2) * 60
      if (substr(rest, 1, 1) == "-") offset = -offset
    } else return -1
    # Days since 1970-01-01, from the civil date (Howard Hinnant).
    if (month <= 2) year--
    era = int(year / 400)
    years = year - era * 400
    days = years * 365 + int(years / 4) - int(years / 100) + int((153 * (month > 2 ? month - 3 : month + 9) + 2) / 5) + substr(time, 9, 2) - 1
    days = era * 146097 + days - 719468
    return days * 86400 + substr(time, 12, 2) * 3600 + substr(time, 15, 2) * 60 + substr(time, 18, 2) - offset
  }
  function name(raw) { sub("^/", "", raw); return raw }
  function hex(count,  pattern) { while (count-- > 0) pattern = pattern "[0-9a-f]"; return pattern }
  function leftover(object) {
    return object ~ /^(mb_e2e_|mb_runner_test_|mb_p12_|mb-.*-connection-)/ ||
      object ~ /^mb_cerbos_.*_policy_/ ||
      object ~ ("^preview_" hex(32) "_gw") ||
      object ~ ("^mb-" hex(40) "-gw[0-9]+-")
  }
'

# docker on the test container's own daemon.
inner() {
  docker exec "$container" docker "$@"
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
# Only pgrep's exit 1, no dockerd left, counts as stopped: a missing pgrep or
# a failed exec would otherwise let docker stop SIGKILL a running daemon.
stop_inner_daemon() {
  say "stopping the inner Docker daemon and its containers"
  local status=0
  docker exec --user 0 "$container" pkill -TERM -x dockerd || status=$?
  # pkill: 0 signalled, 1 no dockerd to signal.
  case $status in
    0 | 1) ;;
    *) die "cannot signal the inner Docker daemon (exit $status); nothing was stopped or replaced" ;;
  esac
  local waited
  for waited in $(seq 120); do
    status=0
    docker exec --user 0 "$container" pgrep -x dockerd > /dev/null || status=$?
    case $status in
      1) return 0 ;;
      0) sleep 1 ;;
      *) die "cannot tell whether the inner Docker daemon stopped (pgrep exit $status). Nothing was replaced, but the inner stacks may be down. $(restart_hint)" ;;
    esac
  done
  die "the inner Docker daemon did not stop within $waited seconds. Nothing was replaced, but the inner stacks are stopping or down. $(restart_hint)"
}

restart_hint() {
  printf '%s' "Read docker exec $container tail /var/log/dockerd.log, then bring them back with docker restart --time 60 $container: its entrypoint starts the daemon, which starts every container set to restart"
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

# The entrypoint gives the cache volume to vscode before it starts the inner
# daemon, so a daemon that answers means uv sync can write its cache. A fresh
# volume arrives owned by root, and syncing sooner fails on it.
wait_for_entrypoint() {
  local waited
  for waited in $(seq 90); do
    docker exec "$container" docker info > /dev/null 2>&1 && return 0
    sleep 1
  done
  die "$container's own Docker daemon did not answer after $waited seconds; read docker logs $container"
}

json_string() {
  local text=${1//\\/\\\\} code char
  text=${text//\"/\\\"}
  text=${text//$'\n'/\\n}
  text=${text//$'\r'/\\r}
  text=${text//$'\t'/\\t}
  # Every other control character is invalid in a JSON string as it is.
  for code in {1..31}; do
    printf -v char '%b' "\\0$(printf '%03o' "$code")"
    [[ $text == *"$char"* ]] || continue
    text=${text//"$char"/$(printf '\\u%04x' "$code")}
  done
  printf '"%s"' "$text"
}

# What the server can tell of a proof's command: run_command_kind is declared
# for pytest or vitest, suite for a full or release run and opaque for any
# script, which hides the tests it runs; run_test_files counts the test files
# it names. An opaque proof gets a note: plan names the files.
describe_command() {
  run_test_files=0
  case "$run_kind" in
    proof) ;;
    *)
      run_command_kind=suite
      return 0
      ;;
  esac
  local word
  for word in $run_command; do
    [[ $word == */proof_tests.py ]] && continue
    [[ ${word%%::*} =~ \.(py|tsx?)$ ]] && run_test_files=$((run_test_files + 1))
  done
  case "$run_command" in
    "uv run "*pytest* | "uv run "*proof_tests.py* | "pnpm "*vitest* | "npx vitest"*)
      run_command_kind=declared
      ;;
    *) run_command_kind=opaque ;;
  esac
  if [ "$run_command_kind" = opaque ]; then
    say "this proof runs a script, so the host cannot see which tests it runs; test-vm.sh plan lists the files a diff needs"
  fi
  if [ "$run_command_kind" = declared ] && [ "$run_test_files" = 0 ]; then
    say "this proof names no test file, so it runs a whole folder or suite; test-vm.sh plan lists the files a diff needs"
  fi
  return 0
}

# run KIND EXCLUSIVE SHA COMMAND...: the run's stdout goes to check.json for
# a full or release run and to log.txt otherwise; its stderr goes to log.txt.
run() {
  run_kind=$1 run_exclusive=$2 run_sha=$3 run_jobs_busy=false run_jobs_cpu='' run_jobs_cpus=null
  shift 3
  run_command="$*"
  describe_command
  check_queue
  [[ $run_sha =~ ^[0-9a-f]{40}$ ]] || die "$run_sha is not a full 40-character commit"
  local clone=$checkouts/$run_sha
  local lock=$checkouts/$run_sha.lock
  exec 9> "$lock"
  flock --nonblock 9 || die "another run of $run_sha, or mb dev clean removing its clone, holds $lock"
  local slots
  slots=$(slot_count)
  take_slot "$slots" "$run_exclusive"
  share_host "$slots" "$run_exclusive"

  run_started=$(date +%s)
  run_jobs_cpu=$(jobs_cpu)
  results=$checkouts/results/$run_sha/$run_kind-$(date -u +%Y%m%dT%H%M%SZ)
  mkdir -p "$results"
  run_status=1
  pid_file=$results/pid
  run_mark=
  exec_pid=
  disk_before="0 0 0"
  disk_after="0 0 0"
  # From here on, however the run ends (an error, Ctrl-C, a lost ssh
  # session), finish writes the summary and the reaper removes the clone.
  trap finish EXIT
  timed_out=0
  trap 'timed_out=1; stop_run; run_status=124; say "stopped: the proof ran past its limit of $run_limit_minutes minutes; set another with --minutes N (1 to 60)"; exit 124' USR1
  trap 'stop_run; exit 130' INT
  trap 'stop_run; exit 143' TERM
  trap 'stop_run; exit 129' HUP
  read -r disk_before < <(disk) || disk_before="0 0 0"

  local stdout_file=$results/log.txt
  [ "$run_kind" = proof ] || stdout_file=$results/check.json

  sync_tools
  # The arm64 entry is kernel-wide; put it back if the host lost it since the
  # container started (stack/dev/README.md). An image older than this flag
  # refuses, and install replaces it.
  docker exec "$container" sudo --non-interactive /usr/local/bin/mb-test-entrypoint --binfmt ||
    die "cannot check the arm64 emulation in $container; run test-vm.sh install to rebuild it"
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

  # The command writes its pid and carries the run's mark, so an interrupt
  # here stops it and everything it started in the container too: docker
  # exec does not pass a signal on (stop_run).
  run_mark=${results#"$checkouts"/results/}-$$
  local passed=(--env "MB_TEST_RUN=$run_mark")
  if [ -n "${MB_CHECK_CPUS:-}" ]; then
    passed+=(--env "MB_CHECK_CPUS=$MB_CHECK_CPUS")
  fi
  # A command in the background reads nothing unless it is told what to read.
  if [ "$run_stdin" = 1 ]; then
    passed+=(--interactive)
  else
    exec {input_fd}< /dev/null
  fi
  # Both streams append: a proof's go to one file, and a plain > would write its
  # output over the errors already there. Only the command itself reads the
  # input: setup.sh gets none.
  docker exec "${passed[@]}" --workdir "$clone" "$container" bash -c \
    'echo $$ > "$1"; shift; stack/dev/setup.sh < /dev/null > /dev/null && exec "$@"' \
    run "$pid_file" "$@" <&"$input_fd" >> "$stdout_file" 2>> "$results/log.txt" &
  exec_pid=$!
  exec {input_fd}<&-
  run_status=0
  # A proof has a limit, counted from here: the slot is held and the command
  # started. The watchdog signals this script, which stops the run as a kill does.
  watchdog=
  if [ "$run_kind" = proof ]; then
    local self=$$
    {
      # It lets go of the slot and the commit's lock. A kill by the script's name
      # ends this shell too, before finish can end its sleep, and that sleep would
      # hold them until the limit.
      for lock_fd in 9 "${slot_fds[@]}"; do exec {lock_fd}>&-; done
      sleep "${MB_TEST_LIMIT_SECONDS:-$((run_limit_minutes * 60))}" && kill -USR1 "$self"
    } 2> /dev/null &
    watchdog=$!
  fi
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
    # A stop right after the start can come before the command wrote its pid,
    # or before docker exec started it at all: give it up to ten seconds.
    local waited=0 stop_status=0
    while [ ! -s "$pid_file" ] && kill -0 "$exec_pid" 2> /dev/null && [ "$waited" -lt 20 ]; do
      sleep 0.5
      waited=$((waited + 1))
    done
    # Root, so it reaches processes a test started as another user.
    docker exec --user 0 "$container" "$tools/stack/dev/stop-run.sh" "$run_mark" "$pid_file" ||
      stop_status=$?
    [ "$stop_status" -eq 0 ] ||
      say "stop-run.sh failed (exit $stop_status); read docker exec $container ps -ef"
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
  if [ -n "${watchdog:-}" ]; then
    pkill -P "$watchdog" 2> /dev/null
    kill "$watchdog" 2> /dev/null
  fi
  run_finished=$(date +%s)
  run_jobs_cpus=$(jobs_cpus_during)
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

# The CPUs the host's jobs containers used on average over the run, from
# their CPU time at its start and at its end, to one decimal; null when no
# jobs container was sampled at its start.
jobs_cpus_during() {
  local seconds=$((${run_finished:-0} - ${run_started:-0})) id usage delta=0
  local -A before=()
  [ -n "$run_jobs_cpu" ] && [ "$seconds" -gt 0 ] || {
    echo null
    return
  }
  while read -r id usage; do before[$id]=$usage; done <<< "$run_jobs_cpu"
  while read -r id usage; do
    [ -n "${before[$id]:-}" ] && [ "$usage" -ge "${before[$id]}" ] &&
      delta=$((delta + usage - before[$id]))
  done < <(jobs_cpu)
  local tenths=$((delta / 100000 / seconds))
  echo "$((tenths / 10)).$((tenths % 10))"
}

write_summary() {
  local total_before free_before percent_before total_after free_after percent_after
  read -r total_before free_before percent_before <<< "$disk_before"
  read -r total_after free_after percent_after <<< "$disk_after"
  local seconds=$((run_finished - run_started))
  {
    printf '{\n'
    printf '  "sha": "%s",\n  "kind": "%s",\n  "command": %s,\n' "$run_sha" "$run_kind" "$(json_string "$run_command")"
    printf '  "command_kind": "%s",\n  "test_files": %d,\n' "$run_command_kind" "$run_test_files"
    printf '  "exit_code": %d,\n  "started": "%s",\n  "finished": "%s",\n' \
      "$run_status" "$(utc "$run_started")" "$(utc "$run_finished")"
    printf '  "duration_seconds": %d,\n  "results": "%s",\n' "$seconds" "$results"
    printf '  "timed_out": %s,\n  "limit_minutes": %s,\n' \
      "$([ "${timed_out:-0}" = 1 ] && echo true || echo false)" "${run_limit_minutes:-null}"
    printf '  "exclusive": %s,\n  "jobs_running_at_start": %s,\n  "jobs_cpus_during": %s,\n' \
      "$([ "$run_exclusive" = 1 ] && echo true || echo false)" "$run_jobs_busy" "${run_jobs_cpus:-null}"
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
    [ "${timed_out:-0}" != 1 ] ||
      printf 'timed out: the proof ran past its limit of %s minutes (--minutes N sets another, 1 to 60)\n' "$run_limit_minutes"
    printf 'receipt: %s command, %d test files named, %d.%d of %s minutes\n' \
      "$run_command_kind" "$run_test_files" $((seconds / 60)) $((seconds % 60 * 10 / 60)) "${run_limit_minutes:-no}"
    printf 'results: %s\n' "$results"
  } > "$results/summary.txt"
}

# Seconds since the epoch as UTC text, on GNU and BSD date alike.
utc() {
  date -u -d "@$1" +%Y-%m-%dT%H:%M:%SZ 2> /dev/null || date -u -r "$1" +%Y-%m-%dT%H:%M:%SZ
}

# Holds new runs from taking a slot, with who paused and why, until resume.
# With --wait it returns once every slot is free: the host then runs no test.
pause() {
  local wait=0 dir=$checkouts/slots each file files
  if [ "${1:-}" = --wait ]; then
    wait=1
    shift
  fi
  for each in "$@"; do
    [[ $each != --* ]] || usage
  done
  mkdir -p "$dir"
  # Under the queue lock: a run that took a slot before this holds a slot
  # lock --wait waits for, and every run after it sees the file.
  exec 6> "$dir/queue.lock"
  flock 6
  printf '%s by %s at %s\n' "${*:-paused}" "$(id -un)" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$dir/paused.$$"
  mv -f "$dir/paused.$$" "$dir/paused"
  exec 6>&-
  say "new test runs in $checkouts wait until test-vm.sh resume; runs already going finish"
  [ "$wait" = 1 ] || return 0
  local slots
  slots=$(slot_count)
  mapfile -t files < <(slot_files "$dir" "$slots")
  for file in "${files[@]}"; do
    exec 7> "$file"
    flock 7
    exec 7>&-
  done
  say "every test slot is free"
}

resume() {
  rm -f "$checkouts/slots/paused"
  say "test runs in $checkouts go on"
}

# Started as root, the script runs again as the user who owns the checkouts
# folder: root's git refuses that user's clones as of dubious ownership, and
# what root wrote to the queue's folder would be root's. sudo drops the
# environment, so the caller's own MB_TEST_* and MB_CHECK_* settings go along
# by name; the owner works out the folder again. By uid, so an owner with no
# name, or a second name for root, still works. GNU stat on a VM, BSD on a Mac.
owner=$(stat -c %u "$checkouts" 2> /dev/null || stat -f %u "$checkouts" 2> /dev/null) || owner=''
if [ "$(id -u)" = 0 ] && [ -n "$owner" ] && [ "$owner" != 0 ]; then
  settings=()
  while IFS= read -r name; do
    settings+=("$name=${!name}")
  done < <(compgen -e | grep -E '^MB_(TEST|CHECK)_' || true)
  exec sudo -u "#$owner" -- env "${settings[@]}" "$tools/stack/dev/test-vm.sh" "$@"
fi

exclusive=0
run_limit_minutes=''
run_tests=0
run_stdin=0
input_fd=
if [[ ${1:-} =~ ^(proof|full|release)$ ]]; then
  kind=$1
  shift
  while [ $# -gt 0 ]; do
    case "$1" in
      --exclusive)
        exclusive=1
        shift
        ;;
      --minutes)
        [ "$kind" = proof ] || die "--minutes limits a proof; $kind runs have no limit"
        [[ ${2:-} =~ ^[1-9][0-9]?$ ]] && [ "$2" -le 60 ] ||
          die "--minutes takes a whole number from 1 to 60, not ${2:-nothing}"
        run_limit_minutes=$2
        shift 2
        ;;
      --tests)
        [ "$kind" = proof ] || die "--tests names the files of a proof; $kind runs have none"
        run_tests=1
        shift
        ;;
      --stdin)
        [ "$kind" = proof ] || die "--stdin is for the command of a proof; $kind runs read nothing"
        run_stdin=1
        shift
        ;;
      *) break ;;
    esac
  done
  if [ "$run_stdin" = 1 ]; then
    [ "$run_tests" = 0 ] || die "--stdin needs a command that reads it: proof --stdin SHA -- CMD"
    [ ! -t 0 ] || die "--stdin takes a pipe or a file, not a terminal, which would show what is typed"
    # Set aside until the command starts, so nothing this script runs from here
    # on, such as git or docker, can read any of it.
    exec {input_fd}<&0 < /dev/null
  fi
  set -- "$kind" "$@"
fi
[ "${1:-}" != proof ] || run_limit_minutes=${run_limit_minutes:-10}

case "${1:-}" in
  pause)
    shift
    check_queue
    pause "$@"
    ;;
  resume)
    [ $# -eq 1 ] || usage
    check_queue
    resume
    ;;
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
    sha=${2:-}
    if [ "$run_tests" = 1 ]; then
      [ $# -ge 3 ] && [ "$3" != -- ] || usage
      shift 2
      run proof "$exclusive" "$sha" uv run --frozen python apps/cli/scripts/proof_tests.py "$@"
    else
      [ $# -ge 4 ] && [ "$3" = -- ] || usage
      shift 3
      run proof "$exclusive" "$sha" "$@"
    fi
    ;;
  full)
    [ $# -eq 2 ] || usage
    run full "$exclusive" "$2" uv run mb check --all --e2e --json
    ;;
  release)
    [ $# -eq 2 ] || usage
    # What release.py sets (release_proof_environment in checks/e2e_proofs.py).
    run release "$exclusive" "$2" env MB_TEST_ROTATION=all MB_WARNING_SWEEP=full \
      MB_E2E_UPGRADES=full uv run mb check --all --e2e --json
    ;;
  clean)
    shift
    check_queue
    sync_tools
    reaper "$@"
    ;;
  *)
    usage
    ;;
esac
