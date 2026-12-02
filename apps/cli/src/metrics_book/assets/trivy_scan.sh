#!/bin/sh
# Keep the canary independent of project paths and skip flags.
trivy "$@"
project_status=$?
trivy config --config /mb/config/trivy_config.yaml --format json \
  --include-non-failures --exit-code 0 --ignorefile /dev/null \
  --skip-check-update --skip-version-check --disable-telemetry \
  --output /tmp/mb-trivy-canary.json /mb/canary
canary_status=$?
printf 'MB_TRIVY_CANARY\n' >&2
if [ -f /tmp/mb-trivy-canary.json ]; then cat /tmp/mb-trivy-canary.json >&2; fi
if [ "$project_status" -ne 0 ]; then exit "$project_status"; fi
exit "$canary_status"
