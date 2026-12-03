#!/usr/bin/env bash
# The test container's hourly clean: mb dev clean, from the checkout
# stack/dev/test-vm.sh install named, over the per-commit clones. The
# entrypoint starts it as root beside dockerd, so it can remove what
# containers wrote into a clone as another uid. A failed round is logged and
# the next one runs as usual; nothing here stops the container.
set -uo pipefail

log=/var/log/mb-test-janitor.log
interval=${MB_TEST_CLEAN_INTERVAL:-3600}
mb=$MB_TEST_TOOLS/.venv/bin/mb

while true; do
  {
    date -u +%Y-%m-%dT%H:%M:%SZ
    if [ -x "$mb" ]; then
      (cd "$MB_TEST_TOOLS" && PYTHONDONTWRITEBYTECODE=1 "$mb" dev clean \
        --checkouts "$MB_TEST_CHECKOUTS" --json)
    else
      printf 'no %s yet: stack/dev/test-vm.sh install syncs it\n' "$mb"
    fi
  } >> "$log" 2>&1
  # Keep the log to its last rounds.
  tail -n 5000 "$log" > "$log.tmp" && mv "$log.tmp" "$log"
  sleep "$interval"
done
