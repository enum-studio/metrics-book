#!/usr/bin/env bash
# The public demo's whole flow, from a host with only Docker and git: start a
# fresh stack from a released wheel's ecommerce sample, check it as an
# anonymous visitor, then point the Caddy edge at it. The old stack keeps
# serving until the switch, which restarts Caddy for about a second.
# docs/operations/public-demo.md is the runbook.
#
#   stack/dev/demo.sh deploy VERSION     a new stack from metrics-book==VERSION,
#                                        checked, then live
#   stack/dev/demo.sh check [DIR]        the visitor checks again, on the live
#                                        stack or the stack in DIR
#   stack/dev/demo.sh apply [DIR]        the demo's compose settings again, then
#                                        the checks; stops a chain that is running
#   stack/dev/demo.sh switch DIR         the visitor checks on the stack in DIR,
#                                        then live; rolls back to a kept stack
#   stack/dev/demo.sh status             what is live and every stack kept
#   stack/dev/demo.sh retire DIR         remove a stack that is not live: its
#                                        containers, its volumes, its folder
#
# Run it as a user in the docker group. Settings, all optional:
#   DEMO_ROOT         where the stacks live (/srv/demo)
#   DEMO_ORIGIN       the public address (https://demo.metricsbook.io)
#   DEMO_EDGE         the Caddy container with host networking (demo-edge)
#   DEMO_CADDYFILE    its Caddyfile on the host (/srv/demo-edge/Caddyfile)
#   DEMO_TOOLS_IMAGE  an image with Python 3.13, uv, git and the docker CLI,
#                     such as the test image of stack/dev/test.Dockerfile
#                     (metrics-book-test)
#   DEMO_PORT         the api's loopback port (the first free one from 18790)
#   DEMO_CODE_OWNER   the project's CODEOWNERS reviewer (@mbrummerstedt)
#
# A stack holds only the shipped sample: mb init, the ecommerce template,
# access/anonymous.yml with the viewer role and no search provider, as the
# anonymous_access check requires. Its chain runs once at start and then every
# day at 00:30 UTC, so the sample reaches yesterday and its freshness stays
# current. Exit 0 done, 1 refused or a check failed, 2 used wrongly.
set -euo pipefail

here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
root=${DEMO_ROOT:-/srv/demo}
origin=${DEMO_ORIGIN:-https://demo.metricsbook.io}
edge=${DEMO_EDGE:-demo-edge}
caddyfile=${DEMO_CADDYFILE:-/srv/demo-edge/Caddyfile}
tools=${DEMO_TOOLS_IMAGE:-metrics-book-test}
host=${origin#https://}
host=${host%%/*}

say() {
  printf 'demo: %s\n' "$*" >&2 || true
}

die() {
  say "$*"
  exit 1
}

usage() {
  sed -n '7,19p' "${BASH_SOURCE[0]}" | sed 's/^# *//' >&2
  exit 2
}

# The tools image as this user, on the host's Docker and network, with the
# stacks folder and these scripts at the same paths as on the host: compose
# binds name host paths.
in_tools() {
  local socket=/var/run/docker.sock
  docker run --rm --init --network host --pids-limit 4096 \
    --user "$(id -u):$(id -g)" --group-add "$(stat -c %g "$socket")" \
    --env HOME=/tmp/demo-home --env DEMO_ORIGIN="$origin" \
    --env DEMO_CODE_OWNER="${DEMO_CODE_OWNER:-@mbrummerstedt}" \
    --env GIT_AUTHOR_NAME="Metrics Book demo" --env GIT_AUTHOR_EMAIL=demo@example.com \
    --env GIT_COMMITTER_NAME="Metrics Book demo" --env GIT_COMMITTER_EMAIL=demo@example.com \
    --volume "$socket:$socket" --volume "$root:$root" --volume "$here:$here:ro" \
    --workdir "$root" --entrypoint bash "$tools" "$@"
}

live_dir() {
  [ -f "$root/live" ] && cat "$root/live" || true
}

free_port() {
  local port=${DEMO_PORT:-18790}
  while ss -ltnH "( sport = :$port )" | grep -q .; do
    [ -z "${DEMO_PORT:-}" ] || die "port $port is taken; set DEMO_PORT to a free one"
    port=$((port + 1))
  done
  echo "$port"
}

deploy() {
  local version=$1 dir port stamp
  [[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || {
    say "VERSION is a release such as 0.5.26, not $version"
    exit 2
  }
  [ -n "$(docker image ls --quiet "$tools")" ] ||
    die "the tools image $tools is not on this host; build stack/dev/test.Dockerfile or set DEMO_TOOLS_IMAGE"
  [ -n "$(docker ps --quiet --filter "name=^${edge}$")" ] || die "the edge container $edge is not running"
  [ -f "$caddyfile" ] || die "$caddyfile does not exist"
  local free
  free=$(df -P "$root" | awk 'NR == 2 { print int($4 * 100 / $2) }')
  [ "$free" -ge 15 ] || die "only $free% of the disk is free; the demo refuses data under 15%"
  port=$(free_port)
  stamp=$(date -u +%Y%m%dT%H%M%SZ)
  dir=$root/$version-$stamp
  mkdir -p "$dir"
  printf 'version=%s\nport=%s\n' "$version" "$port" > "$dir/stack.env"
  say "building $dir on port $port"
  in_tools -c "uv venv --quiet --python 3.13 $dir/venv && uv pip install --quiet --python $dir/venv/bin/python metrics-book==$version && $dir/venv/bin/python -I $here/demo_stack.py build $version $dir $port" > "$dir/deploy.log" 2>&1 ||
    die "the stack in $dir did not start; $dir/deploy.log says why. The live demo is unchanged. Retire it with: $0 retire $dir"
  in_tools -c "$dir/venv/bin/python -I $here/demo_stack.py check http://127.0.0.1:$port $version" ||
    die "the stack in $dir failed a visitor check; the live demo is unchanged. Retire it with: $0 retire $dir"
  switch "$dir" "$port" "$version"
}

# Point Caddy at the new stack. The Caddyfile is root's, so a throwaway
# container of the edge's own image writes and validates it; admin is off, so
# Caddy restarts to read it. A failed probe through the edge puts the old file
# back.
switch() {
  local dir=$1 port=$2 version=$3 image folder name backup
  image=$(docker ps --filter "name=^${edge}$" --format '{{.Image}}')
  folder=$(dirname "$caddyfile")
  name=$(basename "$caddyfile")
  backup=$name.before-$(basename "$dir")
  printf '{\n\tadmin off\n}\n\n%s {\n\ttls internal\n\treverse_proxy 127.0.0.1:%s\n}\n' "$host" "$port" > "$dir/Caddyfile"
  docker run --rm --network none --volume "$folder:/edge" --volume "$dir/Caddyfile:/new:ro" \
    --entrypoint sh "$image" -c \
    "caddy validate --adapter caddyfile --config /new > /tmp/validate 2>&1 || { cat /tmp/validate >&2; exit 1; }; cp -p /edge/$name /edge/$backup && cp /new /edge/$name" ||
    die "the new Caddyfile did not validate; nothing changed"
  docker restart "$edge" > /dev/null || true
  local served='' tries=0
  while [ $tries -lt 20 ]; do
    served=$(curl --silent --insecure --max-time 5 --resolve "$host:443:127.0.0.1" "https://$host/health" || true)
    case $served in *"\"version\":\"$version\""*) break ;; esac
    tries=$((tries + 1))
    sleep 1
  done
  case $served in
    *"\"version\":\"$version\""*) ;;
    *)
      docker run --rm --network none --volume "$folder:/edge" --entrypoint sh "$image" -c "cp -p /edge/$backup /edge/$name"
      docker restart "$edge" > /dev/null || true
      die "the edge did not serve $version from $dir; the old Caddyfile is back"
      ;;
  esac
  local previous
  previous=$(live_dir)
  printf '%s\n' "$dir" > "$root/live.new"
  mv -f "$root/live.new" "$root/live"
  say "live: $origin serves $version from $dir (port $port); Caddyfile backup $folder/$backup"
  [ -z "$previous" ] || say "the previous stack $previous keeps running; once the new one is checked: $0 retire $previous"
}

# A stack folder under the root, resolved, or a refusal.
stack_dir() {
  local dir
  dir=$(realpath -e -- "$1" 2> /dev/null) || die "$1 does not exist"
  case $dir in "$root"/*/* | *[[:space:]]*) die "DIR must be a stack folder directly under $root, not $1" ;; "$root"/*) ;; *) die "DIR must be a stack under $root, not $1" ;; esac
  [ -f "$dir/stack.env" ] || die "$dir holds no demo stack"
  printf '%s\n' "$dir"
}

check() {
  local dir port version
  dir=$(stack_dir "${1:-$(live_dir)}")
  port=$(sed -n 's/^port=//p' "$dir/stack.env")
  version=$(sed -n 's/^version=//p' "$dir/stack.env")
  in_tools -c "$dir/venv/bin/python -I $here/demo_stack.py check http://127.0.0.1:$port $version"
}

apply() {
  local dir
  dir=$(stack_dir "${1:-$(live_dir)}")
  in_tools -c "$dir/venv/bin/python -I $here/demo_stack.py apply $dir api anfra jobs"
  check "$dir"
}

switch_to() {
  local dir port version
  dir=$(stack_dir "$1")
  check "$dir" || die "the stack in $dir failed a visitor check; the live demo is unchanged"
  port=$(sed -n 's/^port=//p' "$dir/stack.env")
  version=$(sed -n 's/^version=//p' "$dir/stack.env")
  switch "$dir" "$port" "$version"
}

status() {
  local live each
  live=$(live_dir)
  say "live: ${live:-none}"
  for each in "$root"/*/stack.env; do
    [ -f "$each" ] || continue
    printf '%s %s\n' "$(dirname "$each")" "$(tr '\n' ' ' < "$each")"
  done
  curl --silent --insecure --max-time 5 --resolve "$host:443:127.0.0.1" "https://$host/health" || true
  echo
}

retire() {
  local dir port status=0
  dir=$(stack_dir "$1")
  [ "$dir" != "$(live_dir)" ] || die "$dir is live; deploy another first"
  port=$(sed -n 's/^port=//p' "$dir/stack.env")
  [[ $port =~ ^[0-9]+$ ]] || die "$dir/stack.env names no port"
  grep -q "reverse_proxy 127.0.0.1:$port\$" "$caddyfile" || status=$?
  [ "$status" -eq 1 ] || die "the edge still points at $dir, or $caddyfile is unreadable"
  # A build that failed before mb init or the wheel install has no stack to reset.
  if [ -x "$dir/venv/bin/mb" ] && [ -f "$dir/project/stack.yml" ]; then
    in_tools -c "cd $dir/project && MB_DEV_PORT=$port $dir/venv/bin/mb dev reset --json"
  fi
  # Containers wrote some of the folder as their own users.
  docker run --rm --network none --user 0 --volume "$root:$root" --entrypoint rm "$tools" -rf "$dir"
  say "retired $dir"
}

case "${1:-}" in
  deploy)
    [ $# -eq 2 ] || usage
    deploy "$2"
    ;;
  check)
    [ $# -le 2 ] || usage
    check "${2:-}"
    ;;
  apply)
    [ $# -le 2 ] || usage
    apply "${2:-}"
    ;;
  switch)
    [ $# -eq 2 ] || usage
    switch_to "$2"
    ;;
  status)
    [ $# -eq 1 ] || usage
    status
    ;;
  retire)
    [ $# -eq 2 ] || usage
    retire "$2"
    ;;
  *) usage ;;
esac
