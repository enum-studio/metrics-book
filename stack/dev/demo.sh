#!/usr/bin/env bash
# The public demo's whole flow, from a host with only Docker and git: start a
# fresh stack from a released wheel's ecommerce sample, check it as an
# anonymous visitor, then point the Caddy edge at it. The old stack keeps
# serving until the switch, which restarts Caddy for about a second.
# docs/operations/public-demo.md is the runbook.
#
#   stack/dev/demo.sh deploy VERSION     a new stack from metrics-book==VERSION,
#                                        checked, then live
#   stack/dev/demo.sh try VERSION        the same stack and checks, and never
#                                        live; it needs no edge. A full commit of
#                                        this checkout in place of VERSION builds
#                                        the images and mb from it
#   stack/dev/demo.sh check [DIR]        the visitor checks again, on the live
#                                        stack or the stack in DIR
#   stack/dev/demo.sh apply [DIR]        the demo's compose settings again, then
#                                        the checks; stops a chain that is running
#   stack/dev/demo.sh switch DIR         the visitor checks on the stack in DIR,
#                                        then live; rolls back to a kept stack
#   stack/dev/demo.sh press              one order as a guest through the public
#                                        addresses of the live stack's app
#   stack/dev/demo.sh ranges             what changed in Cloudflare's address
#                                        ranges since cloudflare_ranges.txt
#   stack/dev/demo.sh status             what is live and every stack kept
#   stack/dev/demo.sh retire DIR         remove a stack that is not live: its
#                                        containers, its volumes, its folder
#
# Run it as a user in the docker group. Settings, all optional:
#   DEMO_ROOT         where the stacks live (/srv/demo)
#   DEMO_ORIGIN       the public address (https://demo.metricsbook.io)
#   DEMO_EDGE         the Caddy container with host networking (demo-edge)
#   DEMO_CADDYFILE    its Caddyfile on the host (/srv/demo-edge/Caddyfile); every
#                     sites/*.caddy beside it is one more site the edge serves
#   DEMO_TOOLS_IMAGE  an image with Python 3.13, uv, git and the docker CLI,
#                     such as the test image of stack/dev/test.Dockerfile
#                     (metrics-book-test)
#   DEMO_PORT         the api's loopback port (the first free one from 18790)
#   DEMO_CODE_OWNER   the project's CODEOWNERS reviewer (@mbrummerstedt)
#   DEMO_APP_ORIGIN   the public address of the Orders app, such as
#                     https://orders.example.com; a deploy with it starts the app
#                     beside the stack, the stack's monitoring and its sender,
#                     which can send to that app and to nothing else (none)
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
app_origin=${DEMO_APP_ORIGIN:-}
ranges_file=$here/cloudflare_ranges.txt

say() {
  printf 'demo: %s\n' "$*" >&2 || true
}

die() {
  say "$*"
  exit 1
}

usage() {
  sed -n '7,27p' "${BASH_SOURCE[0]}" | sed 's/^# *//' >&2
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

# Every number after a colon in the edge's file, which its ports are among, and the
# ports of every stack here, one a line. A stack that is down keeps its ports: the
# edge would serve whatever took them.
held_ports() {
  local file folder text
  if [ -e "$caddyfile" ]; then
    text=$(cat "$caddyfile") || die "$caddyfile is unreadable, so the edge's ports are unknown"
    grep -oE ':[0-9]+' <<< "$text" | tr -d : || true
  else
    file=$(docker ps --all --quiet --filter "name=^${edge}$") || die "docker does not answer"
    [ -z "$file" ] ||
      die "$caddyfile of the container $edge is missing or out of reach, so the edge's ports are unknown"
  fi
  [ -r "$root" ] || die "$root cannot be listed, so its stacks' ports are unknown"
  for folder in "$root"/*/; do
    [ ! -d "$folder" ] || [ -x "$folder" ] ||
      die "$folder cannot be entered, so its ports are unknown"
  done
  for file in "$root"/*/stack.env; do
    [ -e "$file" ] || continue
    text=$(cat "$file") || die "$file is unreadable, so its ports are unknown"
    sed -n -e 's/^port=//p' -e 's/^app_port=//p' <<< "$text"
  done
}

free_port() {
  local port=${1:-${DEMO_PORT:-18790}} held listens
  # Outside POSIX mode set -e ends at a command substitution.
  held=$(held_ports) || exit 1
  while
    listens=$(ss -ltnH "( sport = :$port )") || die "ss does not say who listens on port $port"
    grep -qx "$port" <<< "$held" || [ -n "$listens" ]
  do
    [ $# -gt 0 ] || [ -z "${DEMO_PORT:-}" ] ||
      die "port $port is taken, or a stack here or the edge holds it; set DEMO_PORT to a free one"
    port=$((port + 1))
  done
  echo "$port"
}

# The app's address is an https origin on the default port and nothing else, as
# the api takes it, and on a host of its own.
check_app_origin() {
  local form='^https://([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$'
  [[ $app_origin =~ $form ]] ||
    die "DEMO_APP_ORIGIN is an https origin alone, such as https://orders.example.com, not $app_origin"
  local demo_host
  demo_host=$(printf '%s' "${host%%:*}" | tr '[:upper:]' '[:lower:]')
  [ "${app_origin#https://}" != "$demo_host" ] ||
    die "DEMO_APP_ORIGIN needs a host of its own, not the demo's $demo_host"
}

# The list's addresses, one a line.
listed_ranges() {
  grep -v -e '^#' -e '^$' "$ranges_file"
}

# A range is an IPv4 or IPv6 network no wider than /8 or /19: a few short
# prefixes would otherwise trust everyone.
is_range() {
  local octet='(25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])'
  local v4="^($octet\.){3}$octet/([89]|[12][0-9]|3[0-2])$"
  local v6='^[0-9a-f]{1,4}:[0-9a-f:]*/(19|[2-9][0-9]|1[01][0-9]|12[0-8])$'
  [[ $1 =~ $v4 || $1 =~ $v6 ]]
}

# With "rollback", a list that is only old warns and goes on.
check_ranges() {
  local read_on read_at now age each
  read_on=$(sed -n 's/^# read: //p' "$ranges_file")
  [[ $read_on =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}$ ]] || die "$ranges_file says no day it was read"
  read_at=$(date -u -d "$read_on" +%s) || die "$ranges_file says no day it was read"
  now=$(date -u +%s)
  [ "$read_at" -le "$now" ] || die "$ranges_file says it was read on $read_on, which has not come yet"
  age=$(((now - read_at) / 86400))
  if [ "$age" -gt 180 ]; then
    local old="Cloudflare's ranges were read on $read_on, over 180 days ago; see what changed with: $0 ranges"
    [ "${1:-}" = rollback ] || die "$old"
    say "$old"
  fi
  while IFS= read -r each; do
    is_range "$each" || die "$ranges_file holds no range: $each"
  done < <(listed_ranges)
}

# Read only when a person asks: no deploy fetches anything from Cloudflare.
ranges() {
  local v4 v6 now each changed
  v4=$(curl --fail --silent --show-error --max-time 20 https://www.cloudflare.com/ips-v4) ||
    die "Cloudflare's IPv4 list did not come"
  v6=$(curl --fail --silent --show-error --max-time 20 https://www.cloudflare.com/ips-v6) ||
    die "Cloudflare's IPv6 list did not come"
  now=$(printf '%s\n%s\n' "$v4" "$v6" | tr -d '\r' | grep -v '^$')
  while IFS= read -r each; do
    is_range "$each" || die "what Cloudflare answered is no list of ranges"
  done <<< "$now"
  changed=$(
    comm -13 <(listed_ranges | sort) <(sort <<< "$now") | sed 's/^/added /'
    comm -23 <(listed_ranges | sort) <(sort <<< "$now") | sed 's/^/removed /'
  )
  if [ -z "$changed" ]; then
    say "no change; set the day in $ranges_file to today"
    return 0
  fi
  printf '%s\n' "$changed"
  say "take these over in $ranges_file, set its day, and deploy"
  return 1
}

# What stack.env of the stack in $1 says of $2, or nothing.
of_stack() {
  sed -n "s/^$2=//p" "$1/stack.env"
}

app_name() {
  echo "metrics-book-demo-orders-$(basename "$1")"
}

# The commit $2 of this checkout as a checkout of its own in $1, for mb to build
# from. Its commit is the only one there, whatever branch holds it.
take_commit() {
  local dir=$1 commit=$2 top
  top=$(git -C "$here" rev-parse --show-toplevel) || return 1
  git init --quiet "$dir/core" &&
    git -C "$dir/core" fetch --quiet --depth 1 \
      --upload-pack 'git -c uploadpack.allowAnySHA1InWant=true upload-pack' \
      "file://$top" "$commit" &&
    git -C "$dir/core" checkout --quiet --detach "$commit"
}

# The app's image, from the release's own commit of this checkout, or from the
# commit of a try.
build_app() {
  local dir=$1 from=$2 top
  top=$(git -C "$here" rev-parse --show-toplevel) || return 1
  git -C "$top" archive --format=tar "$from" -- package.json pnpm-lock.yaml \
    pnpm-workspace.yaml .npmrc packages/app examples/app-starter stack/dev/demo_orders.Dockerfile |
    docker build --quiet --file stack/dev/demo_orders.Dockerfile --tag "$(app_name "$dir" | tr '[:upper:]' '[:lower:]')" - \
      >> "$dir/deploy.log" 2>&1
}

# One container, on a loopback port and a network of its own, where no container
# reaches another. The network is not internal: the app reads the demo's public
# keys. Its key is a file that only the user it runs as can read, so docker
# inspect and ps show none. Every failure returns: the caller's || turns set -e
# off in here.
start_app() {
  local dir=$1 port=$2 app_port=$3 name image project hash subnet tries=0
  name=$(app_name "$dir")
  image=$(tr '[:upper:]' '[:lower:]' <<< "$name")
  project=$(docker ps --filter "publish=$port" --format '{{.Label "com.docker.compose.project"}}') ||
    return 1
  # The dev overlay gives a stack one /24, 10.x.y, from its project's hash, and
  # takes its first thirteen /28s. This is the fourteenth.
  [[ $project =~ ^mb_([0-9a-f]{8})($|-) ]] || {
    say "no compose project of a stack listens on port $port"
    return 1
  }
  hash=$((16#${BASH_REMATCH[1]} % 65536))
  subnet=10.$((hash / 256)).$((hash % 256)).208/28
  docker network create --driver bridge --opt com.docker.network.bridge.enable_icc=false \
    --subnet "$subnet" --label "com.docker.compose.project=$project" "$name" > /dev/null || return 1
  docker run --rm --network none --user 0 --cap-drop ALL --cap-add CHOWN \
    --volume "$dir/app.key:/app.key" --entrypoint chown "$image" 10001:10001 /app.key || return 1
  docker run --detach --name "$name" --init --restart unless-stopped --network "$name" \
    --label "com.docker.compose.project=$project" \
    --read-only --cap-drop ALL --security-opt no-new-privileges \
    --memory 256m --memory-swap 256m --cpus 1 --cpu-shares 1024 --pids-limit 128 \
    --ulimit core=1 \
    --log-opt max-size=10m --log-opt max-file=3 \
    --publish "127.0.0.1:$app_port:5174" \
    --env METRICS_BOOK_URL="$origin" --env APP_ORIGIN="$(of_stack "$dir" app_origin)" \
    --env METRICS_BOOK_SIGNING_KEY_FILE=/run/secrets/signing_key \
    --volume "$dir/app.key:/run/secrets/signing_key:ro" "$image" > /dev/null || return 1
  until curl --silent --fail --max-time 5 --output /dev/null \
    "http://127.0.0.1:$app_port/.well-known/metrics-book.json"; do
    tries=$((tries + 1))
    [ "$tries" -lt 30 ] || return 1
    sleep 1
  done
}

# A new stack of a release, checked. With "try" it stops there, and there only
# it may be a commit that nobody released.
deploy() {
  local version=$1 live=${2:-live} dir port stamp app_port='' commit='' from package
  if [ -n "$app_origin" ]; then
    check_app_origin
    say "Setting DEMO_APP_ORIGIN opens the sender on the demo's stack: it can send to the Orders app and to nothing else."
  fi
  if [ "$live" = try ] && [[ $version =~ ^[0-9a-f]{40}$ ]]; then
    commit=$version
    version=$(git -C "$here" show "$commit:apps/cli/src/metrics_book/__init__.py" |
      sed -n 's/^__version__ = "\(.*\)"$/\1/p') || die "this checkout has no commit $commit"
  fi
  [[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || {
    say "VERSION is a release such as 0.5.26, not $version"
    exit 2
  }
  [ -n "$(docker image ls --quiet "$tools")" ] ||
    die "the tools image $tools is not on this host; build stack/dev/test.Dockerfile or set DEMO_TOOLS_IMAGE"
  if [ "$live" = live ]; then
    [ -n "$(docker ps --quiet --filter "name=^${edge}$")" ] || die "the edge container $edge is not running"
    [ -f "$caddyfile" ] || die "$caddyfile does not exist"
  fi
  check_ranges
  from=${commit:-v$version}
  if [ -n "$app_origin" ]; then
    git -C "$here" cat-file -e "$from:stack/dev/demo_orders.Dockerfile" ||
      die "this checkout has no $from with the app; fetch the tags"
  fi
  local free
  free=$(df -P "$root" | awk 'NR == 2 { print int($4 * 100 / $2) }')
  [ "$free" -ge 15 ] || die "only $free% of the disk is free; the demo refuses data under 15%"
  port=$(free_port)
  stamp=$(date -u +%Y%m%dT%H%M%SZ)
  dir=$root/$version-$stamp
  # Two of one version in one second would share it.
  mkdir "$dir" || die "$dir is there already; run this again"
  printf 'version=%s\nport=%s\n' "$version" "$port" > "$dir/stack.env"
  package=metrics-book==$version
  if [ -n "$commit" ]; then
    printf 'commit=%s\n' "$commit" >> "$dir/stack.env"
    take_commit "$dir" "$commit" >> "$dir/deploy.log" 2>&1 ||
      die "the commit could not be checked out; $dir/deploy.log says why. Retire it with: $0 retire $dir"
    package=$dir/core/apps/cli
  fi
  if [ -n "$app_origin" ]; then
    printf 'app_origin=%s\n' "$app_origin" >> "$dir/stack.env"
    build_app "$dir" "$from" ||
      die "the app's image did not build; $dir/deploy.log says why. The live demo is unchanged. Retire it with: $0 retire $dir"
  fi
  say "building $dir on port $port"
  in_tools -c "uv venv --quiet --python 3.13 $dir/venv && uv pip install --quiet --python $dir/venv/bin/python $package && $dir/venv/bin/python -I $here/demo_stack.py build $version $dir $port" >> "$dir/deploy.log" 2>&1 || {
    grep '^the sender is not up' "$dir/deploy.log" >&2 || true
    die "the stack in $dir did not start; $dir/deploy.log says why. The live demo is unchanged. Retire it with: $0 retire $dir"
  }
  if [ -n "$app_origin" ]; then
    # Picked now: the build took long enough for another to take it.
    app_port=$(free_port $((port + 1)))
    printf 'app_port=%s\n' "$app_port" >> "$dir/stack.env"
    start_app "$dir" "$port" "$app_port" ||
      die "the app of $dir did not start; docker logs $(app_name "$dir") says why. The live demo is unchanged. Retire it with: $0 retire $dir"
  fi
  visit "$dir" ||
    die "the stack in $dir failed a visitor check; the live demo is unchanged. Retire it with: $0 retire $dir"
  if [ "$live" != live ]; then
    say "$dir passed its checks and is not live. Remove it with: $0 retire $dir"
    return
  fi
  switch "$dir" "$port" "$version"
}

# One host of the edge. What reaches the api or the app as X-Forwarded-For is the
# one address Caddy read, never what a visitor wrote.
site() {
  printf '\n%s {\n\ttls internal\n\treverse_proxy 127.0.0.1:%s {\n' "$1" "$2"
  printf '\t\theader_up X-Forwarded-For {client_ip}\n\t\theader_up X-Forwarded-Host {host}\n\t}\n}\n'
}

# The whole Caddyfile of the stack in $1. Only a connection from Cloudflare's
# ranges may say the visitor's address, in the header Cloudflare itself sets;
# from anywhere else it is the connection's own.
edge_config() {
  local app
  printf '{\n\tadmin off\n\tservers {\n\t\ttrusted_proxies static %s\n\t\tclient_ip_headers Cf-Connecting-Ip\n\t}\n}\n' \
    "$(listed_ranges | paste -s -d ' ' -)"
  site "$host" "$2"
  app=$(of_stack "$1" app_origin)
  [ -z "$app" ] || site "${app#https://}" "$(of_stack "$1" app_port)"
}

# Adds every other site of the edge, a file sites/*.caddy beside its Caddyfile, to
# the file in $1. One that cannot be read or does not validate is left out: it may
# not keep the demo from being served.
add_sites() {
  local file=$1 image=$2 each
  for each in "$(dirname "$caddyfile")"/sites/*.caddy; do
    [ -e "$each" ] || [ -L "$each" ] || continue
    rm -f "$file.log"
    if { cat "$file" && echo && cat "$each"; } > "$file.with" &&
      docker run --rm --network none --volume "$file.with:/new:ro" --entrypoint caddy "$image" \
        validate --adapter caddyfile --config /new > "$file.log" 2>&1; then
      mv -f "$file.with" "$file"
    else
      cat "$file.log" 2> /dev/null >&2 || true
      say "WARNING: $each does not validate or is unreadable, so the edge does not serve it"
    fi
  done
  rm -f "$file.with" "$file.log"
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
  edge_config "$dir" "$port" > "$dir/Caddyfile"
  add_sites "$dir/Caddyfile" "$image"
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
  [ -z "$previous" ] || [ "$previous" = "$dir" ] ||
    say "the previous stack $previous keeps running; once the new one is checked: $0 retire $previous"
}

# A stack folder under the root, resolved, or a refusal.
stack_dir() {
  local dir
  dir=$(realpath -e -- "$1" 2> /dev/null) || die "$1 does not exist"
  case $dir in "$root"/*/* | *[[:space:]]*) die "DIR must be a stack folder directly under $root, not $1" ;; "$root"/*) ;; *) die "DIR must be a stack under $root, not $1" ;; esac
  [ -f "$dir/stack.env" ] || die "$dir holds no demo stack"
  printf '%s\n' "$dir"
}

# The visitor checks on the stack in $1, at its loopback ports. With "public",
# which only a live stack can pass, also at the app's public address.
visit() {
  local dir=$1 port version app=''
  port=$(of_stack "$dir" port)
  version=$(of_stack "$dir" version)
  if [ -n "$(of_stack "$dir" app_origin)" ]; then
    app=" http://127.0.0.1:$(of_stack "$dir" app_port) $(of_stack "$dir" app_origin)${2:+ $2}"
  fi
  in_tools -c "$dir/venv/bin/python -I $here/demo_stack.py check http://127.0.0.1:$port $version$app"
}

check() {
  local dir public=''
  dir=$(stack_dir "${1:-$(live_dir)}")
  [ "$dir" != "$(live_dir)" ] || public=public
  visit "$dir" "$public"
}

press() {
  local dir app
  dir=$(stack_dir "$(live_dir)")
  app=$(of_stack "$dir" app_origin)
  [ -n "$app" ] || die "the live stack $dir has no app"
  in_tools -c "$dir/venv/bin/python -I $here/demo_stack.py press $app"
}

apply() {
  local dir
  dir=$(stack_dir "${1:-$(live_dir)}")
  check_ranges
  in_tools -c "$dir/venv/bin/python -I $here/demo_stack.py apply $dir api anfra jobs"
  check "$dir"
}

# Whether the containers on the ports of the stack in $1 are its own: a check asks a
# port, and any stack of the same version would pass it. mb names a stack's
# containers by the path of its project.
answers_itself() {
  local dir=$1 project app_port
  project=mb_$(printf '%s' "$(cd "$dir/project" && pwd -P)" | sha256sum | cut -c1-8)
  [ -n "$(docker ps --quiet --filter "publish=$(of_stack "$dir" port)" --filter "name=^$project-api-")" ] ||
    return 1
  app_port=$(of_stack "$dir" app_port)
  [ -z "$app_port" ] ||
    [ -n "$(docker ps --quiet --filter "publish=$app_port" --filter "name=^$(app_name "$dir")$")" ]
}

switch_to() {
  local dir port version status=0
  dir=$(stack_dir "$1")
  grep -q '^commit=' "$dir/stack.env" || status=$?
  [ "$status" -eq 1 ] ||
    die "$dir was built from a commit nobody released, so it never goes live, or its stack.env is unreadable"
  check_ranges rollback
  answers_itself "$dir" ||
    die "$dir is not up on its own ports; the live demo is unchanged"
  visit "$dir" || die "the stack in $dir failed a visitor check; the live demo is unchanged"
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
  local dir port app_port status=0
  dir=$(stack_dir "$1")
  [ "$dir" != "$(live_dir)" ] || die "$dir is live; deploy another first"
  port=$(sed -n 's/^port=//p' "$dir/stack.env")
  [[ $port =~ ^[0-9]+$ ]] || die "$dir/stack.env names no port"
  app_port=$(of_stack "$dir" app_port)
  # A host that only tries stacks has neither an edge nor its Caddyfile.
  if [ -e "$caddyfile" ] || [ -n "$(docker ps --all --quiet --filter "name=^${edge}$")" ]; then
    grep -qE "reverse_proxy 127\.0\.0\.1:($port${app_port:+|$app_port})( \{)?\$" "$caddyfile" || status=$?
  else
    [ ! -f "$root/live" ] ||
      die "$root/live names a live stack, but there is no container $edge and no $caddyfile; set DEMO_EDGE and DEMO_CADDYFILE"
    status=1
  fi
  [ "$status" -eq 1 ] || die "the edge still points at $dir, or $caddyfile is unreadable"
  # By app_origin: a build that failed has no app_port and may have the image.
  if [ -n "$(of_stack "$dir" app_origin)" ]; then
    local name
    name=$(app_name "$dir")
    [ -z "$(docker ps --all --quiet --filter "name=^${name}$")" ] ||
      docker rm --force "$name" > /dev/null
    [ -z "$(docker network ls --quiet --filter "name=^${name}$")" ] ||
      docker network rm "$name" > /dev/null
    docker image rm "$(tr '[:upper:]' '[:lower:]' <<< "$name")" > /dev/null 2>&1 || true
  fi
  # A build that failed before mb init or the wheel install has no stack to reset.
  if [ -x "$dir/venv/bin/mb" ] && [ -f "$dir/project/stack.yml" ]; then
    in_tools -c "cd $dir/project && MB_DEV_PORT=$port $dir/venv/bin/mb dev reset --json"
  fi
  # The core's images of a try from a commit, tagged by the checkout's path.
  if grep -q '^commit=' "$dir/stack.env"; then
    local tag each
    tag=mb_$(printf '%s' "$dir/core" | sha256sum | cut -c1-8)
    for each in api jobs; do
      docker image rm "metrics-book-$each:$tag" > /dev/null 2>&1 || true
    done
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
  try)
    [ $# -eq 2 ] || usage
    deploy "$2" try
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
  press)
    [ $# -eq 1 ] || usage
    press
    ;;
  ranges)
    [ $# -eq 1 ] || usage
    ranges
    ;;
  retire)
    [ $# -eq 2 ] || usage
    retire "$2"
    ;;
  *) usage ;;
esac
