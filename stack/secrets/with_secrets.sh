#!/bin/bash -p
# The shared entrypoint for api, jobs, serve_init, anfra and restore.
# Restore uses its host-injected environment and fetches no provider values.
#
#   with_secrets.sh <container> -- <command...>
#
# Starts the command with that container's secrets in its environment, from the
# provider MB_SECRETS_PROVIDER names: sops, env or infisical. Values go only
# into the command's environment: nothing here prints one, and the script never
# runs with set -x: it turns tracing off first, even when SHELLOPTS turned it on.
set +x
# Only installed standard-library code runs before this root-to-worker exec.
if [[ ${1:-} == jobs && $EUID == 0 ]]; then
  exec /app/.venv/bin/python3 -I -m metrics_book_runner.identity "$0" "$@"
fi
# TMOUT makes bash's read give up on a slow pipe, which would cut a list short.
unset TMOUT
# Transport policy belongs to the stack, before any provider or child starts.
transport_names=(SSLKEYLOGFILE sslkeylogfile HTTP_PROXY HTTPS_PROXY ALL_PROXY NO_PROXY
  http_proxy https_proxy all_proxy no_proxy)
unset "${transport_names[@]}"
# Host launch controls are never inputs to an entrypoint container, including
# the internal containers whose Infisical values arrive from a host run.
for name in ${!DOCKER_@} ${!DOCKERCLI_@} ${!COMPOSE_@} ${!BUILDKIT_@} ${!BUILDX_@} ${!XDG_@} DOCKER COMPOSE TMPDIR; do
  unset "$name"
done
set -euo pipefail

say() {
  printf 'with_secrets.sh: %s\n' "$*" >&2
}

readonly MONITORING_CONFIGURATION_PLACEHOLDER=configuration-only

exec_loaded() {
  case "$container" in
    api | jobs)
      if [ "${VICTORIAMETRICS_PASSWORD:-}" = "$MONITORING_CONFIGURATION_PLACEHOLDER" ]; then
        say "monitoring.password_placeholder: set VICTORIAMETRICS_PASSWORD in $container's provider scope to a real credential, then restart $container"
        exit 1
      fi
      ;;
  esac
  exec "$@"
}

# The identity signs in to Infisical and goes nowhere else. It comes from a file
# (below), never the environment, so whatever sets the environment cannot send it
# to another server, and no command under any provider is given one.
unset INFISICAL_UNIVERSAL_AUTH_CLIENT_ID INFISICAL_UNIVERSAL_AUTH_CLIENT_SECRET \
  INFISICAL_TOKEN

# sops runs its command through /bin/sh -c, so the command reaches it as one
# string: each argument in single quotes, each single quote in it written '\''.
quote_for_sh() {
  local rest=$1 quoted="" head
  while [[ $rest == *\'* ]]; do
    head=${rest%%\'*}
    quoted+=$head"'\\''"
    rest=${rest#*\'}
  done
  printf "'%s%s'" "$quoted" "$rest"
}

# The names a container's command may receive under sops or Infisical: the
# manifest's for it (the core's and the project's), written by mb build into the
# image separated by whitespace, root's and read-only. A name that is not a plain
# variable name, the Infisical identity's own, and any name that changes how a
# program loads or runs (the same list as RESERVED_NAMES in secrets/manifest.py,
# which a test keeps equal) are dropped.
names_file() {
  printf '%s/secret_names/%s' "${PROJECT_ROOT:-/project}" "$1"
}
allowed_names() {
  local name
  tr -s '[:space:]' '\n' < "$(names_file "$1")" | while IFS= read -r name; do
    # shellcheck disable=SC2221,SC2222 # the reserved block repeats INFISICAL_* on purpose
    case "$name" in
      INFISICAL_* | "" | [!A-Z]* | *[!A-Z0-9_]*) ;;
      # RESERVED_NAMES begins
      DOCKER | COMPOSE | DOCKER_* | DOCKERCLI_* | COMPOSE_* | BUILDKIT_* | BUILDX_*) ;;
      INFISICAL_* | SOPS_* | XDG_* | TMPDIR) ;;
      NODE_OPTIONS | NODE_PATH | NODE_EXTRA_CA_CERTS | NODE_TLS_REJECT_UNAUTHORIZED) ;;
      OPENSSL_CONF | OPENSSL_MODULES | OPENSSL_ENGINES) ;;
      LD_* | DYLD_* | PYTHON* | BASH_ENV | ENV | PATH | HOME | IFS | TMOUT) ;;
      SHELLOPTS | BASHOPTS | PS4 | CDPATH | GLOBIGNORE | SSL_CERT_FILE | SSL_CERT_DIR) ;;
      SSLKEYLOGFILE | HTTP_PROXY | HTTPS_PROXY | ALL_PROXY | NO_PROXY) ;;
      sslkeylogfile | http_proxy | https_proxy | all_proxy | no_proxy) ;;
      # RESERVED_NAMES ends
      *) printf '%s\n' "$name" ;;
    esac
  done
}

# Reads infisical export's JSON on stdin and prints "NAME base64(value)" for each
# of the names in its arguments, and nothing else of the folder. It exits 1,
# saying nothing of the input, on anything but a list of {key, value} strings.
parse_folder() {
  if command -v python3 > /dev/null; then
    python3 -I -c '
import base64, json, sys
try:
    wanted = set(sys.argv[1:])
    for item in json.load(sys.stdin):
        key, value = item["key"], item["value"]
        if not isinstance(key, str) or not isinstance(value, str) or "\0" in value:
            raise ValueError
        if key in wanted:
            print(key, base64.b64encode(value.encode()).decode())
except Exception:
    sys.exit(1)
' "$@" 2> /dev/null
  elif command -v node > /dev/null; then
    node -e '
const wanted = new Set(process.argv.slice(1));
let text = "";
process.stdin.on("data", (chunk) => (text += chunk)).on("end", () => {
  try {
    const lines = [];
    for (const { key, value } of JSON.parse(text)) {
      if (
        typeof key !== "string" ||
        typeof value !== "string" ||
        value.includes("\0") ||
        !value.isWellFormed()
      )
        throw new Error();
      if (wanted.has(key))
        lines.push(key + " " + Buffer.from(value).toString("base64"));
    }
    process.stdout.write(lines.map((line) => line + "\n").join(""));
  } catch {
    process.exit(1);
  }
});
' "$@" 2> /dev/null
  else
    return 1
  fi
}

if [ "$#" -lt 3 ] || [ "$2" != "--" ]; then
  say "usage: with_secrets.sh <container> -- <command...>"
  exit 2
fi
container=$1
shift 2

case "$container" in
  api | jobs | serve_init | anfra | restore) ;;
  *)
    say "the container must be api, jobs, serve_init, anfra or restore"
    exit 2
    ;;
esac

# The reviewed host startup injects restore's exact four names through Compose.
# Its internal network cannot reach a provider, and it holds no provider key.
if [ "$container" = restore ]; then
  exec "$@"
fi

if [[ $container == jobs && $EUID == 1001 ]]; then
  case "${MB_SECRETS_PROVIDER:-}" in
    sops) credential=${SOPS_AGE_KEY_FILE:-/run/secrets/age.key} ;;
    infisical) credential=${MB_INFISICAL_IDENTITY_FILE:-/run/secrets/infisical_identity} ;;
    *) credential="" ;;
  esac
  if [[ -n $credential ]] && [[ $(stat -Lc '%u:%a' -- "$credential") != 1001:400 ]]; then
    say "jobs provider file must be owned by uid 1001 with mode 0400"
    exit 1
  fi
fi

case "${MB_SECRETS_PROVIDER:-}" in
  env)
    # Whatever started the container has set the variables already.
    exec_loaded "$@"
    ;;
  sops)
    file="${PROJECT_ROOT:-/project}/secrets/${container}.enc.yaml"
    if [ ! -r "$file" ]; then
      say "$file is missing; mb secrets init writes one for each container, then rebuild the image"
      exit 1
    fi
    if [ ! -r "$(names_file "$container")" ]; then
      say "the container manifest names file is missing; rebuild the image"
      exit 1
    fi
    allowed=" $(allowed_names "$container" | tr '\n' ' ') "
    # Restrict the bytes before bash reads them: YAML accepts other line breaks
    # and bash cannot preserve NUL bytes in a command substitution.
    if [ "$(LC_ALL=C tr -cd '\n -~' < "$file" | wc -c)" != "$(wc -c < "$file")" ]; then
      say "encrypted file has bytes sops does not write"
      exit 1
    fi
    saw_sops=""
    in_sops=""
    metadata_key=""
    # An indented flow root can hide keys among lines that look like metadata.
    saw_root=""
    # Sops emits plain top-level names and indented metadata. Refuse any other
    # top-level syntax rather than trying to interpret arbitrary YAML in bash.
    while IFS= read -r line || [ -n "$line" ]; do
      case "$line" in
        'sops:')
          saw_sops=1
          saw_root=1
          in_sops=1
          metadata_key=""
          continue
          ;;
        '' | \#*) continue ;;
        ' '*)
          [ -n "$saw_root" ] || {
            say "name outside container manifest"
            exit 1
          }
          [ -n "$in_sops" ] || {
            say "unsupported sops metadata"
            exit 1
          }
          # Only age has nested content. Other key services can fetch a writer's URL.
          case "$line" in
            '    '[!\ ]*)
              metadata_key=${line#'    '}
              metadata_key=${metadata_key%%:*}
              case "$metadata_key" in
                age | lastmodified | mac | unencrypted_suffix | version) ;;
                *)
                  say "unsupported sops metadata"
                  exit 1
                  ;;
              esac
              ;;
            '        '*)
              [ "$metadata_key" = age ] || {
                say "unsupported sops metadata"
                exit 1
              }
              ;;
            *)
              say "unsupported sops metadata"
              exit 1
              ;;
          esac
          continue
          ;;
      esac
      in_sops=""
      name=${line%%:*}
      case "${line#"$name"}" in
        ':' | ': '*) ;;
        *)
          say "name outside container manifest"
          exit 1
          ;;
      esac
      case "$name" in
        *[!A-Za-z0-9_]*)
          say "name outside container manifest"
          exit 1
          ;;
      esac
      saw_root=1
      case " ${transport_names[*]} " in
        *" $name "*) continue ;;
      esac
      case "$name" in
        '' | [!A-Za-z_]*)
          say "name outside container manifest"
          exit 1
          ;;
      esac
      case "$allowed" in
        *" $name "*) ;;
        *)
          say "name outside container manifest: $name; ask a person to run mb secrets remove $name --container $container, or, if $name is a secret this container needs, rebuild the image so its names file lists $name"
          exit 1
          ;;
      esac
    done < "$file"
    if [ -z "$saw_sops" ]; then
      say "name outside container manifest"
      exit 1
    fi
    # An older encrypted file can still contain a now-reserved transport name.
    # Sops' child shell must check the loaded value, not the inherited one.
    command_line="unset ${transport_names[*]}; $(declare -f say exec_loaded)
container=$(quote_for_sh "$container")
MONITORING_CONFIGURATION_PLACEHOLDER=$(quote_for_sh "$MONITORING_CONFIGURATION_PLACEHOLDER")
exec_loaded"
    for argument in "$@"; do
      command_line+=" $(quote_for_sh "$argument")"
    done
    # The container's own key, mounted read-only from
    # /etc/metrics-book/age/<container>.key. It decrypts this container's file
    # and no other. sops' own variable wins when whatever starts the container
    # sets it.
    export SOPS_AGE_KEY_FILE="${SOPS_AGE_KEY_FILE:-/run/secrets/age.key}"
    # A failed integrity check makes sops print a digest of the plaintext values,
    # which a repository writer could test guesses against. exec-env would send
    # that to the container's log, so the same file is checked here first, with
    # the values discarded and sops' text kept out of the log.
    sops_status=0
    sops_error=$(sops decrypt "$file" 2>&1 > /dev/null) || sops_status=$?
    if [ "$sops_status" -ne 0 ]; then
      case "$sops_status:$sops_error" in
        51:* | *[Mm][Aa][Cc]\ [Mm]ismatch* | *[Dd]ata\ integrity* | *[Cc]omputed*)
          say "sops failed: the file does not match its integrity check. Restore it from a trusted commit."
          ;;
        *) printf '%s\n' "$sops_error" >&2 ;;
      esac
      exit "$sops_status"
    fi
    unset sops_error sops_status
    exec sops exec-env --same-process "$file" "$command_line"
    ;;
  infisical)
    case "$container" in
      serve_init | anfra)
        # On internal networks only, with no route to Infisical: whatever starts
        # them sets their variables, as under env. The reviewed host launcher,
        # mb secrets start, checks their folder names before starting Compose.
        exec "$@"
        ;;
    esac
    if ! command -v infisical > /dev/null; then
      say "infisical is not in this image; mb build adds it when stack.yml names the infisical provider"
      exit 1
    fi
    if [ ! -r "$(names_file "$container")" ]; then
      say "$(names_file "$container") is missing; mb build writes it into the image"
      exit 1
    fi
    # Baked into the image by mb build from stack.yml (ENV), so what starts the
    # container cannot point the identity at another server. ${!name:+set} tells
    # whether a variable is set without expanding its value.
    for name in MB_INFISICAL_PROJECT_ID MB_INFISICAL_ENV MB_INFISICAL_DOMAIN; do
      if [ -z "${!name:+set}" ]; then
        say "$name is not set; mb build writes it into the image from stack.yml"
        exit 1
      fi
    done
    # Always given: without it the CLI takes a domain from a .infisical.yaml or
    # .infisical.json in the working directory and sends the credentials there.
    domain=$MB_INFISICAL_DOMAIN
    case "$domain" in
      https://*) ;;
      *)
        say "MB_INFISICAL_DOMAIN must be an https:// URL"
        exit 1
        ;;
    esac
    # The container's own machine identity: two lines, the client id and then the
    # client secret, in a file the host mounts read-only, mode 0400 and owned by
    # the container's user (as the age key is). It is in the environment of the
    # login call alone.
    identity=${MB_INFISICAL_IDENTITY_FILE:-/run/secrets/infisical_identity}
    client_id="" client_secret=""
    if [ -r "$identity" ]; then
      {
        IFS= read -r client_id || [ -n "$client_id" ]
        IFS= read -r client_secret || [ -n "$client_secret" ]
      } < "$identity" || true
    fi
    # As ssh does with a key: a file others can read is not a secret.
    # shellcheck disable=SC2012 # only the mode string of one named file is read
    mode=$(ls -ld -- "$identity" 2> /dev/null | cut -c2-10)
    if [ -n "$mode" ] && [ "${mode:3:6}" != "------" ]; then
      say "$identity is readable by group or others (mode $mode); chmod 0400 it"
      exit 1
    fi
    if [ -z "$client_id" ] || [ -z "$client_secret" ]; then
      say "$identity is missing or empty; it holds $container's client id and client secret, one a line"
      exit 1
    fi
    # No telemetry, no update check, and the log level stated: every call.
    cli=(--telemetry=false -l info)
    export INFISICAL_DISABLE_UPDATE_CHECK=true
    # The CLI's HOME is the tmpfs, since the root is read-only.
    if ! token=$(HOME=/tmp INFISICAL_UNIVERSAL_AUTH_CLIENT_ID=$client_id \
      INFISICAL_UNIVERSAL_AUTH_CLIENT_SECRET=$client_secret \
      infisical login --method=universal-auth --plain --silent \
      --domain "$domain" "${cli[@]}") || [ -z "$token" ]; then
      say "infisical login failed for $container's machine identity"
      exit 1
    fi
    unset client_id client_secret
    # The folder is read once into this shell's memory and never into a process's
    # environment: infisical run would hand every key in it to its child, and a
    # key such as TMOUT or LD_PRELOAD would act on that child before we filtered.
    # The token is in the environment of this one call.
    if ! folder=$(HOME=/tmp INFISICAL_TOKEN=$token infisical export \
      --projectId "$MB_INFISICAL_PROJECT_ID" --env "$MB_INFISICAL_ENV" \
      --path "/$container" --domain "$domain" --format=json "${cli[@]}") ||
      [ -z "$folder" ]; then
      say "infisical export failed for $container's folder"
      exit 1
    fi
    unset token
    names=()
    while IFS= read -r name; do
      names+=("$name")
    done < <(allowed_names "$container")
    if ! parsed=$(printf '%s' "$folder" | parse_folder ${names[@]+"${names[@]}"}); then
      say "infisical export gave $container's folder in a form that could not be read"
      exit 1
    fi
    unset folder
    # The command gets this environment, which the folder never touched, and the
    # allowed values. export is a builtin, so no value is ever on an argument list
    # that ps, auditd or an eBPF monitor records.
    while IFS=' ' read -r name encoded; do
      [ -n "$name" ] || continue
      # The trailing x keeps a value's last newlines through the substitution.
      value=$(printf '%s' "$encoded" | base64 -d && printf x)
      export "$name=${value%x}"
    done < <(printf '%s\n' "$parsed")
    exec_loaded "$@"
    ;;
  *)
    say "MB_SECRETS_PROVIDER must be sops, env or infisical"
    exit 2
    ;;
esac
