#!/bin/sh
set -eu
umask 077
# This directory is a per-container tmpfs, never a persistent bind mount.
test "$(stat -c %a /run/private)" = 700
test "$(stat -f -c %T /run/private)" = tmpfs
require_secret() {
  if [ -z "$1" ]; then
    printf '%s is required\n' "$2" >&2
    return 1
  fi
}
validate_url() {
  if [ "${#1}" -gt 2048 ]; then
    printf '{"code":"monitoring_url_too_long","field":"%s","value":%s,"rule":"URL length must be <= 2048 characters","suggestion":"Set a shorter receiver URL"}\n' "$2" "${#1}" >&2
    return 1
  fi
  authority=${1#*://}
  authority=${authority%%/*}
  authority=${authority%%\?*}
  authority=${authority%%\#*}
  authority=${authority##*@}
  case "$authority" in
    \[*\]) ;;
    *:*)
      port=${authority##*:}
      case "$port" in
        '' | *[!0-9]*) port=0 ;;
        *)
          port=$(printf '%s' "$port" | sed 's/^0*//')
          port=${port:-0}
          ;;
      esac
      if [ "${#port}" -gt 5 ] || [ "$port" -lt 1 ] || [ "$port" -gt 65535 ]; then
        printf '{"code":"monitoring_url_port_invalid","field":"%s","value":null,"rule":"Receiver URL ports must contain digits and be 1 to 65535","suggestion":"Set a URL with a port from 1 to 65535"}\n' "$2" >&2
        return 1
      fi
      ;;
  esac
  host=${authority%:*}
  host=$(printf '%s' "$host" | tr '[:upper:]' '[:lower:]')
  # Operator-controlled secrets: catch mistakes, not hostile DNS resolving internally.
  host_allowed=true
  case "$1" in
    https://*) ;;
    http://*) [ "$host" = host.docker.internal ] || host_allowed=false ;;
    *) host_allowed=false ;;
  esac
  case "$1" in *[[:space:]]* | *\\*) host_allowed=false ;; esac
  case "$host" in
    host.docker.internal) ;;
    *[!a-z0-9.-]* | *localhost | *.local | *.internal | *.lan | *.corp | home.arpa | *.home.arpa | *.localdomain) host_allowed=false ;;
    *.*) ;;
    *) host_allowed=false ;;
  esac
  case "${host##*.}" in '' | ? | *[!a-z]*) host_allowed=false ;; esac
  if [ "$host_allowed" = true ]; then return 0; fi
  printf '{"code":"monitoring_url_host","field":"%s","value":null,"rule":"Receiver URLs require HTTPS and a literal DNS host outside the local host suffix denylist, except host.docker.internal","suggestion":"Set an https URL on a public host name"}\n' "$2" >&2
  return 1
}
# The mounted config owns the choice; environment drift must fail before readiness.
receiver=$(sed -n 's/^  receiver: //p' /config/alertmanager.yml)
case "$receiver" in
  email)
    require_secret "${ALERT_SMTP_PASSWORD:-}" ALERT_SMTP_PASSWORD
    printf '%s' "$ALERT_SMTP_PASSWORD" > /run/private/email
    ;;
  slack)
    require_secret "${ALERT_SLACK_WEBHOOK_URL:-}" ALERT_SLACK_WEBHOOK_URL
    validate_url "$ALERT_SLACK_WEBHOOK_URL" ALERT_SLACK_WEBHOOK_URL
    printf '%s' "$ALERT_SLACK_WEBHOOK_URL" > /run/private/slack
    ;;
  webhook)
    require_secret "${ALERT_WEBHOOK_URL:-}" ALERT_WEBHOOK_URL
    validate_url "$ALERT_WEBHOOK_URL" ALERT_WEBHOOK_URL
    printf '%s' "$ALERT_WEBHOOK_URL" > /run/private/webhook
    ;;
  *)
    printf '%s\n' 'Rendered receiver must be email, slack or webhook' >&2
    exit 1
    ;;
esac
if [ "${ALERT_RECEIVER:-$receiver}" != "$receiver" ]; then
  printf '%s\n' 'ALERT_RECEIVER must match the rendered receiver' >&2
  exit 1
fi
unset ALERT_SMTP_PASSWORD ALERT_SLACK_WEBHOOK_URL ALERT_WEBHOOK_URL
exec /bin/alertmanager --config.file=/config/alertmanager.yml --storage.path=/tmp --cluster.listen-address=
