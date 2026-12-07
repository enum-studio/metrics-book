#!/usr/bin/env bash
# The merge queue's full suite: a poller that runs the full suite of every
# live merge queue commit on this test VM and reports it to GitHub as the
# commit status "Full suite", the check the queue requires, posted by a GitHub
# App that only this VM holds. A self-hosted Actions runner is out: on a public
# repository a fork's pull request could reach it.
# What it runs is code from this repository's own branches, queued by a writer,
# in the privileged test container of a VM that also serves the public demo.
# So it runs a commit only when GitHub's API lists it as a live merge queue
# entry of a pull request from this repository, never a fork's. A queue-shaped
# ref alone decides nothing.
# stack/dev/README.md says how to install it as a service.
#
#   stack/dev/merge-queue.sh            poll every 30 seconds, forever
#   stack/dev/merge-queue.sh --once     one poll cycle, then exit
#   stack/dev/merge-queue.sh --dry-run  post and run nothing; print what would
#                                       happen as JSON lines (add --once, or
#                                       it polls forever)
#
# Each cycle (1) lists the open pull request heads to main; (2) lists the refs
# under refs/heads/gh-readonly-queue/ and asks GitHub's GraphQL API for the live
# queue entries, in queue order; (3) posts "success" ("Runs on the test VM in
# the merge queue") on each open head of a pull request from this repository
# that it has not posted on, so the pull request can enter the queue, but never
# on a commit that is under a queue ref, a live entry's head commit or already
# finished, and never on a fork's head, so a fork pull request never gets
# "Full suite" and cannot enter the queue; (4) when any live entry is from a
# fork, posts one "failure" on each such entry and runs nothing, because the
# groups behind a fork's entry contain its code; GitHub rebuilds them once the
# fork leaves the queue and the next cycle reads the entries again; (5) else
# takes the first live entry, in queue order, not yet finished, fetches the
# commit into the source repository, posts "pending", runs test-vm.sh full
# <sha>, and posts "success" or "failure". The result is stored before it is
# posted and the commit counts as finished only once the post succeeded; a
# failed post is retried next cycle without running again. Any API error runs
# nothing and retries next cycle. One run at a time. While it runs, a queue ref
# that disappears (GitHub dropped the group) stops the run, and the commit's
# processes in the test container, and posts nothing more.
#
# Settings:
#   MB_QUEUE_APP_ID       the GitHub App's id (required)
#   MB_QUEUE_APP_KEY_FILE the app's private key (~/.config/metrics-book/merge-queue-app.pem;
#                         the script refuses a missing file, a symlink, a file
#                         another user owns, one group or others can read, or
#                         a folder it sits in that another user owns or group or
#                         others can write; checked again before each signing)
#   MB_QUEUE_REMOTE       the public repository (https://github.com/enum-studio/metrics-book.git)
#   MB_QUEUE_API_ROOT     the API host (https://api.github.com)
#   MB_QUEUE_API          the repository's API root ($MB_QUEUE_API_ROOT/repos/enum-studio/metrics-book)
#   MB_QUEUE_STATE        finished commits, one file each (~/.local/state/metrics-book/merge-queue)
#   MB_QUEUE_INTERVAL     seconds between polls (30)
#   MB_QUEUE_WATCH        seconds between looks at the refs during a run (30)
#   MB_QUEUE_TEST_VM      the script that runs the suite (test-vm.sh beside this one)
#   MB_TEST_CHECKOUTS     the clones' folder (/srv/checkouts)
#   MB_TEST_SOURCE        the repository test-vm.sh clones from (/srv/mb.git)
#   MB_TEST_CONTAINER     the test container's name (metrics-book-test)
# The app's key signs a short JWT; the JWT buys an installation token valid for
# an hour, kept in memory and renewed with under five minutes left. The key,
# the JWT and the token are never printed, logged or put on a command line:
# headers and the signing input go to curl and openssl on stdin.
set -euo pipefail
umask 077

here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)
remote=${MB_QUEUE_REMOTE:-https://github.com/enum-studio/metrics-book.git}
api_root=${MB_QUEUE_API_ROOT:-https://api.github.com}
api=${MB_QUEUE_API:-$api_root/repos/enum-studio/metrics-book}
checkouts=${MB_TEST_CHECKOUTS:-/srv/checkouts}
source_repository=${MB_TEST_SOURCE:-/srv/mb.git}
container=${MB_TEST_CONTAINER:-metrics-book-test}
state=${MB_QUEUE_STATE:-$HOME/.local/state/metrics-book/merge-queue}
app_id=${MB_QUEUE_APP_ID:-}
key_file=${MB_QUEUE_APP_KEY_FILE:-$HOME/.config/metrics-book/merge-queue-app.pem}
interval=${MB_QUEUE_INTERVAL:-30}
watch=${MB_QUEUE_WATCH:-30}
test_vm=${MB_QUEUE_TEST_VM:-$here/test-vm.sh}
context='Full suite'
pattern='refs/heads/gh-readonly-queue/*'
entries_limit=50
open_limit=100
fork_description='Fork pull requests do not run on the test VM: land the change on a branch of this repository'
open_description='Runs on the test VM in the merge queue'
queue_query='{"query":"query { repository(owner: \"enum-studio\", name: \"metrics-book\") { mergeQueue(branch: \"main\") { entries(first: 50) { nodes { position headCommit { oid } pullRequest { number isCrossRepository } } } } } }"}'
open_query='{"query":"query { repository(owner: \"enum-studio\", name: \"metrics-book\") { pullRequests(states: OPEN, baseRefName: \"main\", first: 100) { nodes { headRefOid isCrossRepository } } } }"}'

once=no
dry_run=no
for argument in "$@"; do
  case $argument in
    --once) once=yes ;;
    --dry-run) dry_run=yes ;;
    *)
      sed -n '14,18p' "${BASH_SOURCE[0]}" | sed 's/^# *//' >&2
      exit 2
      ;;
  esac
done

say() {
  printf 'merge-queue: %s\n' "$*" >&2 || true
}

die() {
  say "$*"
  exit 1
}

# One JSON line on stdout for --dry-run: the event, then key=value pairs whose
# values are plain words (SHAs, refs, states) or a description.
json_line() {
  local out="{\"event\": \"$1\"" pair
  shift
  for pair in "$@"; do
    out+=", \"${pair%%=*}\": \"${pair#*=}\""
  done
  printf '%s}\n' "$out"
}

mode_of() {
  stat -c %a "$1" 2> /dev/null || stat -f %Lp "$1"
}

# Refuses a key file that is missing, a symlink, owned by another user, or
# readable by group or others, and a folder for it that another user owns or
# group or others can write. Runs before every signing, not only at start.
check_key() {
  [[ $app_id =~ ^[A-Za-z0-9]+$ ]] || die "MB_QUEUE_APP_ID is not set to the GitHub App's id (stack/dev/README.md, The merge queue's full suite)"
  [ ! -L "$key_file" ] || die "$key_file is a symlink; put the key file there itself"
  [ -f "$key_file" ] || die "the app key file $key_file does not exist: a person creates it (stack/dev/README.md, The merge queue's full suite)"
  local mode owner
  mode=$(mode_of "$key_file") || die "cannot read the mode of $key_file"
  owner=$(stat -c %u "$key_file" 2> /dev/null || stat -f %u "$key_file") || die "cannot read the owner of $key_file"
  [ "$owner" = "$(id -u)" ] || die "$key_file is not owned by the user running this script"
  # Any group or other permission bit refuses.
  [ $((8#$mode & 8#077)) -eq 0 ] || die "$key_file is readable by group or others (mode $mode); run chmod 600 on it"
  # A folder others can write lets them swap the file; one another user owns too.
  local folder folder_mode folder_owner
  folder=$(cd "$(dirname "$key_file")" && pwd -P) || die "cannot read the folder of $key_file"
  folder_mode=$(mode_of "$folder") || die "cannot read the mode of $folder"
  folder_owner=$(stat -c %u "$folder" 2> /dev/null || stat -f %u "$folder") || die "cannot read the owner of $folder"
  [ "$folder_owner" = "$(id -u)" ] || die "$folder, which holds the app key, is not owned by the user running this script"
  [ $((8#$folder_mode & 8#022)) -eq 0 ] || die "$folder, which holds the app key, is writable by group or others (mode $folder_mode); run chmod 700 on it"
  command -v openssl > /dev/null || die "openssl is not installed"
  command -v python3 > /dev/null || die "python3 is not installed"
}

b64url() {
  base64 | tr -d '\n=' | tr '+/' '-_'
}

# The app's JWT on stdout: RS256, iss the app id, valid for ten minutes. The
# signing input goes to openssl on stdin.
make_jwt() {
  local now header payload signature iss=$app_id
  now=$(date +%s)
  [[ $iss =~ ^[0-9]+$ ]] || iss="\"$iss\""
  header=$(printf '{"alg":"RS256","typ":"JWT"}' | b64url)
  payload=$(printf '{"iss":%s,"iat":%s,"exp":%s}' "$iss" $((now - 60)) $((now + 540)) | b64url)
  signature=$(printf '%s.%s' "$header" "$payload" | openssl dgst -sha256 -sign "$key_file" -binary | b64url) || return 1
  [ -n "$signature" ] || return 1
  printf '%s.%s.%s' "$header" "$payload" "$signature"
}

# request METHOD URL BEARER [BODY]: the response body on stdout. The bearer goes
# in on stdin as a header file, never in argv.
request() {
  local method=$1 url=$2 bearer=$3 body=${4:-}
  local arguments=(--silent --show-error --fail-with-body --max-time 30 --header @- --request "$method")
  [ -z "$body" ] || arguments+=(--data "$body")
  printf 'Authorization: Bearer %s\nAccept: application/vnd.github+json\n' "$bearer" |
    curl "${arguments[@]}" "$url"
}

token=
token_expiry=0
installation=

# Makes $token an installation token with more than five minutes left.
ensure_token() {
  local now jwt response parsed
  now=$(date +%s)
  if [ -n "$token" ] && [ $((token_expiry - now)) -gt 300 ]; then
    return 0
  fi
  token=
  check_key
  jwt=$(make_jwt) || {
    say "could not sign the app's JWT"
    return 1
  }
  if [ -z "$installation" ]; then
    response=$(request GET "$api/installation" "$jwt") || {
      say "could not read the app's installation"
      return 1
    }
    installation=$(printf '%s' "$response" | python3 -I -c 'import json, sys
print(int(json.load(sys.stdin)["id"]))' 2> /dev/null) || {
      installation=
      say "the installation answer was not understood"
      return 1
    }
  fi
  response=$(request POST "$api_root/app/installations/$installation/access_tokens" "$jwt") || {
    say "could not get an installation token"
    return 1
  }
  parsed=$(printf '%s' "$response" | python3 -I -c 'import calendar, json, sys, time
data = json.load(sys.stdin)
value = data["token"]
assert value and " " not in value
expires = calendar.timegm(time.strptime(data["expires_at"], "%Y-%m-%dT%H:%M:%SZ"))
print(value, expires)' 2> /dev/null) || {
    say "the installation token answer was not understood"
    return 1
  }
  read -r token token_expiry <<< "$parsed"
}

# graphql BODY: the answer's JSON on stdout.
graphql() {
  ensure_token || return 1
  request POST "$api_root/graphql" "$token" "$1"
}

# Live queue entries in queue order, as "<oid|-> <pr number> <true|false: from
# a fork> <position|->". "-" stands for a null head commit or a missing
# position. Any error, in transport or in the answer, fails, so nothing runs: a
# null pullRequest, a fork flag that is not a bool, a full answer (the limit
# of one answer, so later entries would be unseen), and positions that are
# not exactly 1..n all count as an unexpected answer, and the reason goes to
# stderr.
queue_entries() {
  local answer
  answer=$(graphql "$queue_query") || return 1
  printf '%s' "$answer" | python3 -I -c 'import json, re, sys
data = json.load(sys.stdin)
if data.get("errors"):
    sys.exit(1)
queue = data["data"]["repository"]["mergeQueue"]
if queue is None:
    sys.exit(1)
nodes = queue["entries"]["nodes"] or []
if len(nodes) >= int(sys.argv[1]):
    sys.exit("the queue answer is full (%d entries); entries beyond it are not seen" % len(nodes))
positions = [node.get("position") for node in nodes]
# Queue order: position when every node has one, else the order of the nodes.
if all(isinstance(position, int) and not isinstance(position, bool) for position in positions):
    if sorted(positions) != list(range(1, len(nodes) + 1)):
        sys.exit("the queue positions are not exactly 1 to %d" % len(nodes))
    nodes = sorted(nodes, key=lambda node: node["position"])
elif any(position is not None for position in positions):
    sys.exit("the queue positions are only partly given")
for node in nodes:
    pull = node.get("pullRequest")
    if not isinstance(pull, dict):
        sys.exit("a queue entry has no pull request")
    number, fork = pull.get("number"), pull.get("isCrossRepository")
    if not (isinstance(number, int) and isinstance(fork, bool)):
        sys.exit("a queue entry has an unexpected pull request")
    commit = node.get("headCommit")
    oid = "-"
    if commit is not None:
        oid = commit.get("oid") if isinstance(commit, dict) else None
        if not (isinstance(oid, str) and re.fullmatch(r"[0-9a-f]{40}", oid)):
            sys.exit("a queue entry has an unexpected head commit")
    position = node.get("position")
    print(oid, number, "true" if fork else "false", position if isinstance(position, int) else "-")' "$entries_limit"
}

# Open pull requests to main as "<head sha> <true|false: from a fork>".
open_heads() {
  local answer
  answer=$(graphql "$open_query") || return 1
  printf '%s' "$answer" | python3 -I -c 'import json, re, sys
data = json.load(sys.stdin)
if data.get("errors"):
    sys.exit(1)
for node in data["data"]["repository"]["pullRequests"]["nodes"] or []:
    oid = node["headRefOid"]
    if not re.fullmatch(r"[0-9a-f]{40}", oid):
        sys.exit(1)
    fork = node["isCrossRepository"]
    if not isinstance(fork, bool):
        sys.exit(1)
    print(oid, "true" if fork else "false")' 2> /dev/null
}

# Every ref under refs/heads/gh-readonly-queue/ as "<sha> <ref>". Fails when
# the remote cannot be listed, so a dropped connection is never mistaken for a
# dropped group.
queue_refs() {
  local listing sha ref
  listing=$(git ls-remote "$remote" "$pattern") || return 1
  while read -r sha ref; do
    [[ $sha =~ ^[0-9a-f]{40}$ ]] || continue
    printf '%s %s\n' "$sha" "$ref"
  done <<< "$listing"
}

# post SHA STATE DESCRIPTION
post() {
  local sha=$1 status=$2 description=${3:0:140} body
  if [ "$dry_run" = yes ]; then
    json_line post "sha=$sha" "state=$status" "context=$context" "description=$description"
    return 0
  fi
  ensure_token || return 1
  body=$(python3 -I -c 'import json, sys
print(json.dumps({"state": sys.argv[1], "context": sys.argv[2], "description": sys.argv[3]}, separators=(",", ":")))' "$status" "$context" "$description") || return 1
  if ! request POST "$api/statuses/$sha" "$token" "$body" > /dev/null; then
    say "could not post $status for $sha"
    return 1
  fi
}

# The failed checks' count from the newest check.json of SHA, or nothing.
failed_checks() {
  local file count
  # shellcheck disable=SC2012 # the names are a SHA and a fixed pattern
  file=$(ls -1t "$checkouts/results/$1"/full-*/check.json 2> /dev/null | head -n 1) || return 0
  # python3 ships with the VM's Ubuntu; the host has no jq.
  if [ -n "$file" ] && command -v python3 > /dev/null; then
    count=$(python3 -I -c 'import json, sys
checks = json.load(open(sys.argv[1])).get("checks") or []
print(sum(1 for check in checks if check.get("passed") is False))' "$file" 2> /dev/null) || return 0
    if [[ $count =~ ^[0-9]+$ ]] && [ "$count" -gt 0 ]; then
      printf '%s' "$count"
    fi
  fi
  return 0
}

# Stops SHA's run: test-vm.sh stops its own exec on TERM; then whatever in the
# container still mentions the commit gets TERM too.
stop_run() {
  local sha=$1 pid=$2 pids
  kill -TERM "$pid" 2> /dev/null || true
  wait "$pid" 2> /dev/null || true
  pids=$(docker exec "$container" pgrep -f "$sha" 2> /dev/null | tr '\n' ' ') || pids=
  if [ -n "${pids// /}" ]; then
    # shellcheck disable=SC2086 # one pid a word
    docker exec "$container" kill -TERM $pids 2> /dev/null || true
  fi
}

mark_done() {
  mkdir -p "$state"
  printf '%s\n' "$2" > "$state/$1"
}

# Posts the stored result of SHA's run; only a successful post marks the commit
# finished. A failed post leaves the result stored, and the next cycle posts
# it again without running the suite again.
post_result() {
  local sha=$1 status description
  { read -r status && read -r description; } < "$state/result/$sha" || return 1
  [[ $status =~ ^(success|failure)$ ]] || return 1
  post "$sha" "$status" "$description" || return 1
  mark_done "$sha" "$status"
  rm -f "$state/result/$sha"
}

# Retries every stored result that was not posted.
retry_results() {
  local file
  [ "$dry_run" = no ] || return 0
  for file in "$state"/result/*; do
    [ -f "$file" ] || continue
    # Only a SHA names a stored result; anything else is not ours.
    [[ ${file##*/} =~ ^[0-9a-f]{40}$ ]] || continue
    post_result "${file##*/}" || say "could not post the stored result for ${file##*/}; will try again"
  done
}

run_one() {
  local sha=$1 ref=$2 started status=0 pid dropped=no current minutes failed description
  if [ "$dry_run" = yes ]; then
    json_line fetch "sha=$sha" "ref=$ref" "into=$source_repository"
    post "$sha" pending 'mb check --all --e2e is running'
    json_line run "sha=$sha" "command=test-vm.sh full $sha"
    return 0
  fi
  if ! git --git-dir="$source_repository" fetch --quiet "$remote" "+$ref:$ref"; then
    say "could not fetch $sha; will try again"
    return 0
  fi
  post "$sha" pending 'mb check --all --e2e is running' || return 0
  started=$(date +%s)
  "$test_vm" full "$sha" > /dev/null 2>&1 &
  pid=$!
  while kill -0 "$pid" 2> /dev/null; do
    sleep "$watch" &
    wait $! || true
    kill -0 "$pid" 2> /dev/null || break
    if current=$(queue_refs) && ! grep -q "/pr-[0-9]*-$sha\$" <<< "$current"; then
      dropped=yes
      say "the queue dropped $sha; stopping its run"
      stop_run "$sha" "$pid"
      break
    fi
  done
  if [ "$dropped" = yes ]; then
    mark_done "$sha" dropped
    return 0
  fi
  wait "$pid" || status=$?
  minutes=$((($(date +%s) - started + 59) / 60))
  mkdir -p "$state/result"
  if [ "$status" = 0 ]; then
    status=success
    description="mb check --all --e2e passed in $minutes min"
  else
    status=failure
    failed=$(failed_checks "$sha")
    description="mb check --all --e2e failed after $minutes min${failed:+, $failed checks failed}; see results/$sha"
  fi
  # Stored first, posted second, finished last.
  printf '%s\n%s\n' "$status" "${description:0:140}" > "$state/result/$sha"
  post_result "$sha" || say "could not post $status for $sha; will post it again next cycle"
}

warn_limit() {
  local count=$1 limit=$2 what=$3
  if [ "$count" -ge "$limit" ]; then
    say "WARNING: GitHub listed $count $what, the limit of one answer; later ones are not seen"
  fi
}

# Posts the pass-through status on each open head of a pull request from this
# repository, except a commit that is under a queue ref, a live entry's head
# commit, finished or already posted on. heads, refs and entries come from this
# cycle, read in that order.
pass_open_heads() {
  local heads=$1 refs=$2 entries=$3 sha fork
  while read -r sha fork; do
    [ -n "$sha" ] || continue
    [ "$fork" = false ] || continue
    [ ! -e "$state/open/$sha" ] || continue
    [ ! -e "$state/$sha" ] || continue
    [ ! -e "$state/result/$sha" ] || continue
    ! grep -q "^$sha " <<< "$refs" || continue
    ! grep -q "^$sha " <<< "$entries" || continue
    if post "$sha" success "$open_description" && [ "$dry_run" = no ]; then
      mkdir -p "$state/open"
      : > "$state/open/$sha"
    fi
  done <<< "$heads"
}

cycle() {
  local heads="" have_heads=no refs entries sha ref fork entry_fork position fork_position
  retry_results
  # Renewed here, not in a substitution's subshell, so the token is kept.
  ensure_token || return 0
  # Open heads first, then the queue's refs and entries, then post.
  if heads=$(open_heads); then
    have_heads=yes
    warn_limit "$(grep -c . <<< "$heads" || true)" "$open_limit" "open pull requests"
  else
    say "could not list open pull requests; will try again"
  fi
  if ! refs=$(queue_refs); then
    say "could not list $remote; running nothing, will try again"
    return 0
  fi
  if ! entries=$(queue_entries); then
    say "could not read the merge queue; running nothing, will try again"
    return 0
  fi
  [ "$have_heads" = no ] || pass_open_heads "$heads" "$refs" "$entries"
  # A fork's code is in every group queued behind its entry: run nothing.
  fork=no
  fork_position=
  while read -r sha _ entry_fork position; do
    [ "$entry_fork" = true ] || continue
    fork=yes
    # The first fork's position; "-" when the answer gave none.
    [ -n "$fork_position" ] || fork_position=$position
    [ "$sha" != - ] || continue
    [ ! -e "$state/$sha" ] || continue
    if post "$sha" failure "$fork_description" && [ "$dry_run" = no ]; then
      mark_done "$sha" fork
    fi
  done <<< "$entries"
  if [ "$fork" = yes ]; then
    # Every commit at or behind the fork holds its code, and a later answer may
    # still list it once the fork has left: it never runs. Rebuilt groups get
    # new SHAs. With no positions, every entry counts.
    if [ "$dry_run" = no ]; then
      while read -r sha _ _ position; do
        [ "$sha" != - ] || continue
        [ ! -e "$state/$sha" ] || continue
        if [ "$fork_position" = - ] || [ "$position" = - ] || [ "$position" -ge "$fork_position" ]; then
          mark_done "$sha" behind-fork
        fi
      done <<< "$entries"
    fi
    say "a fork pull request is queued; running nothing until it leaves the queue"
    return 0
  fi
  # Queue order, not the number in the ref's name. The ref is only a fetch
  # source: GitHub's own list of live entries decides.
  while read -r sha _; do
    [ -n "$sha" ] || continue
    [ "$sha" != - ] || continue
    [ ! -e "$state/$sha" ] || continue
    [ ! -e "$state/result/$sha" ] || continue
    ref=$(awk -v sha="$sha" '$1 == sha && $2 ~ "^refs/heads/gh-readonly-queue/main/pr-[0-9]+-" { print $2; exit }' <<< "$refs")
    if [ -z "$ref" ]; then
      say "$sha has no queue ref yet; skipping it"
      continue
    fi
    run_one "$sha" "$ref"
    # One run per cycle: the next poll lists the queue again.
    return 0
  done <<< "$entries"
}

# The state folder must take a write, or every run would repeat forever.
check_state() {
  [ "$dry_run" = no ] || return 0
  if ! { mkdir -p "$state" && : > "$state/.write-test" && rm -f "$state/.write-test"; } 2> /dev/null; then
    die "cannot create and write the state folder $state; add its folder to ReadWritePaths in the service's drop-in (stack/dev/README.md, The merge queue's full suite)"
  fi
}

check_key
check_state
while true; do
  cycle
  [ "$once" = yes ] && exit 0
  sleep "$interval"
done
