#!/usr/bin/env bash
# Stops one test-vm.sh run inside the test container: every process its
# command started, however deep. test-vm.sh runs it as root in a docker exec
# of its own when a run is stopped (a kill, a lost ssh session or a proof's
# limit).
#
#   stop-run.sh MARK PID_FILE
#
# PID_FILE holds the pid of the run's first process. Its descendants are the
# run, and so is any process whose environment carries MB_TEST_RUN=MARK, which
# test-vm.sh sets on the run: a process whose parent died is reparented and
# leaves the tree, as `mb check`'s children did when only the top process got
# the signal, but it keeps the mark. Each gets SIGTERM once, so it can stop its
# own children and stacks; whatever is left after the grace period
# (MB_STOP_GRACE_SECONDS, 30 by default, longer than `mb check` gives its
# checks) gets SIGKILL. Exits 0 once none is left, 1 if some outlive SIGKILL.
set -u

mark=$1
root=$(cat "$2" 2> /dev/null) || root=
grace=${MB_STOP_GRACE_SECONDS:-30}

# The run's live processes, one pid a line. Zombies are left out: they are
# dead already, and only their parent can remove them.
members() {
  {
    if [ -n "$root" ]; then
      ps -A -o pid= -o ppid= -o stat= | awk -v root="$root" '
        { parent[$1] = $2; zombie[$1] = ($3 ~ /^Z/) }
        END {
          if (!(root in parent)) exit
          found[root] = 1
          do {
            grew = 0
            for (p in parent)
              if (!(p in found) && (parent[p] in found)) { found[p] = 1; grew = 1 }
          } while (grew)
          for (p in found) if (!zombie[p]) print p
        }'
    fi
    if [ -n "$mark" ] && [ -d /proc/self ]; then
      grep -lsxzF "MB_TEST_RUN=$mark" /proc/[0-9]*/environ | cut -d/ -f3
    fi
  } | grep -vx "$$" | sort -nu
}

signalled=" "
deadline=$((SECONDS + grace))
while pids=$(members) && [ -n "$pids" ]; do
  if [ "$SECONDS" -ge "$deadline" ]; then
    # shellcheck disable=SC2086 # one argument per pid
    kill -KILL $pids 2> /dev/null
    for _ in 1 2 3 4 5 6 7 8 9 10; do
      sleep 1
      pids=$(members)
      [ -n "$pids" ] || exit 0
    done
    printf 'stop-run: still running after SIGKILL: %s\n' "$(tr '\n' ' ' <<< "$pids")" >&2
    exit 1
  fi
  # SIGTERM once a process: a second one would cut its own cleanup short.
  for pid in $pids; do
    case "$signalled" in
      *" $pid "*) ;;
      *)
        kill -TERM "$pid" 2> /dev/null
        signalled="$signalled$pid "
        ;;
    esac
  done
  sleep 1
done
exit 0
