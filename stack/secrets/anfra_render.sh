#!/bin/bash -p
set +x
set -euo pipefail

# Sidecar overrides can otherwise reintroduce a scrubbed default credential.
shopt -s nocasematch
while IFS= read -r name; do
  case "$name" in
    GOOGLE_* | GCLOUD_* | GCE_* | CLOUDSDK_* | SNOWFLAKE_* | AWS_* | SF_* | AZURE_* | ANFRA_*_ENV_GOOGLE_* | ANFRA_*_ENV_GCLOUD_* | ANFRA_*_ENV_GCE_* | ANFRA_*_ENV_CLOUDSDK_* | ANFRA_*_ENV_SNOWFLAKE_* | ANFRA_*_ENV_AWS_* | ANFRA_*_ENV_SF_* | ANFRA_*_ENV_AZURE_*) unset "$name" ;;
  esac
done < <(compgen -e)
shopt -u nocasematch
# The pinned Go driver otherwise probes cloud metadata even for key-pair login.
export SNOWFLAKE_DISABLE_PLATFORM_DETECTION=true
config=/data/anfra_config
if [[ ! -e $config/data_sources.credential && ! -L $config/data_sources.credential ]]; then
  config=/repo/.anfra
fi
output=/run/anfra_credentials
reader_pattern='^WAREHOUSE_[A-Z0-9]+_READER_(CREDENTIALS_JSON|PRIVATE_KEY)$'
# Retain shell variables until the marker is checked, but give no child a reader.
for name in ${!WAREHOUSE_@}; do
  [[ ! $name =~ $reader_pattern ]] || export -n "${name?}"
done
scrub_readers() {
  for name in ${!WAREHOUSE_@}; do
    [[ ! $name =~ $reader_pattern ]] || unset "$name"
  done
}
# Every anfra process mounts this volume, and DuckDB's file names would meet in one
# folder, so each takes a folder of its own, behind a link at the one path the
# manifest names. It holds a lock on that folder through tini until it ends, so a
# folder nobody locks belonged to a process that is gone. A folder it cannot clear
# or make is logged and stops no start: pages rarely spill.
scratch=/data/anfra_scratch
if [[ -d $scratch && ! -L $scratch ]]; then
  exec 8< "$scratch"
  if ! flock -w 30 8; then
    printf 'anfra_scratch_busy: another anfra held its lock for 30 seconds\n' >&2
    exit 1
  fi
  shopt -s nullglob dotglob
  for left in "$scratch"/*; do
    if [[ -d $left && ! -L $left ]]; then
      chmod u+rwx -- "$left" || true
      if ! exec 7< "$left"; then
        printf 'anfra_scratch_left: %s\n' "$left" >&2
        continue
      fi
      flock -n 7 || continue
    fi
    rm -rf -- "$left" || printf 'anfra_scratch_left: %s\n' "$left" >&2
  done
  shopt -u nullglob dotglob
  exec 7<&-
  if own=$(mktemp -d "$scratch/XXXXXXXXXX"); then
    exec 9< "$own"
    flock -n 9
    ln -sfnT -- "$own" /tmp/anfra_scratch
  else
    printf 'anfra_scratch_missing: large queries cannot spill until the next start\n' >&2
  fi
  exec 8<&-
fi
refuse() {
  scrub_readers
  printf 'code=credential_invalid field=data_sources.credential value=invalid rule=safe_reader_input suggestion=regenerate_serving_config %s\n' "$*" >&2
  exit 1
}
if [[ ! -e $config/data_sources.credential && ! -L $config/data_sources.credential ]]; then
  scrub_readers
  exec "$@"
fi
umask 077
[[ -d $output && ! -L $output &&
  $(stat -Lc '%u:%a' "$output") == "$EUID:700" &&
  $(stat -f -c %T "$output") == tmpfs ]] || refuse 'output=not_private_tmpfs'
work=$(mktemp -d "$output/.render.XXXXXX")
trap 'rm -rf -- "$work"' EXIT

# Perl and Fcntl are already in the pinned image. Check the exact no-follow,
# nonblocking source descriptor, including a FIFO that already has buffered data.
snapshot() {
  perl -T -MFcntl=O_RDONLY,O_WRONLY,O_CREAT,O_EXCL,O_NOFOLLOW,O_NONBLOCK,S_ISREG -e '
    use strict;
    my @paths;
    for (@ARGV) {
      m{\A(/[^\0\r\n]+)\z} or exit 1;
      push @paths, $1;
    }
    sysopen(my $input, $paths[0], O_RDONLY | O_NOFOLLOW | O_NONBLOCK) or exit 1;
    my @before = stat($input);
    @before && S_ISREG($before[2]) or exit 1;
    sysopen(my $output, $paths[1], O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0600) or exit 1;
    my $total = 0;
    while (1) {
      my $count = sysread($input, my $bytes, 65537 - $total);
      defined($count) or exit 1;
      last if $count == 0;
      $total += $count;
      $total <= 65536 or exit 1;
      print {$output} $bytes or exit 1;
    }
    my @after = stat($input);
    for my $field (0, 1, 2, 7, 9, 10) {
      $before[$field] == $after[$field] or exit 1;
    }
    close($output) or exit 1;
  ' "$1" "$2" 2> /dev/null || refuse 'input=unsafe_file'
}
snapshot "$config/data_sources.credential" "$work/marker"
exec 3< "$work/marker"
[[ -f /dev/fd/3 ]] || refuse 'input=non_regular_snapshot'
key='' variable='' extra=''
IFS=' ' read -r key variable extra <&3 || [[ -n $key ]] || refuse 'marker=empty'
exec 3<&-
# Only validated names may appear in a refusal. Never echo untrusted file bytes.
[[ $key =~ ^(credentials_json|private_key)$ && $variable =~ $reader_pattern && -z $extra ]] || refuse 'marker=invalid'
case "$key:$variable" in
  credentials_json:*_CREDENTIALS_JSON | private_key:*_PRIVATE_KEY) ;;
  *) refuse 'marker=pair' ;;
esac
[[ -n ${!variable+x} ]] || refuse "key=$key env=$variable"
export -n value
value=${!variable}
scrub_readers
[[ -n $value ]] || refuse "key=$key env=$variable"
snapshot "$config/data_sources.template.yml" "$work/template"
exec 4< "$work/template"
[[ -f /dev/fd/4 ]] || refuse 'input=non_regular_snapshot'
# The generators use this small YAML subset. Refuse other YAML before appending
# a credential, particularly block scalars that could turn it into another field.
bad_line=$(awk '
BEGIN {
  token="[A-Za-z0-9_.$@+:/-]"
  plain="([A-Za-z0-9_.$+:/-]" token "*[A-Za-z0-9_.$@+/-]|[A-Za-z0-9_.$+/-])"
  scalar="(" plain "|\047" token "+\047|\"" token "+\")"
}
NR == 1 { if ($0 != "data_sources:") { print NR; exit }; next }
NR == 2 { if ($0 !~ /^  [a-z][a-z0-9_]*:$/) { print NR; exit }; next }
$0 ~ /^    type: [a-z][a-z0-9_]*$/ && NR == 3 { next }
$0 == "    settings:" && !section { section=1; next }
$0 == "    connection:" && section < 2 { section=2; last=0; next }
section && $0 ~ ("^      [a-z][a-z0-9_]*: " scalar "$") { last=NR; next }
{ print NR; exit }
END { if (NR < 5 || section != 2 || last != NR) print NR }
' <&4)
exec 4<&-
[[ -z $bad_line ]] || refuse "line=${bad_line%%$'\n'*}"
[[ $(tail -c 1 "$work/template" | od -An -t x1) == ' 0a' ]] || refuse "line=$(($(wc -l < "$work/template") + 1))"

# Quote every YAML line break rather than letting YAML normalize or re-indent it.
value=${value//\\/\\\\}
value=${value//\"/\\\"}
value=${value//$'\r'/\\r}
value=${value//$'\n'/\\n}
value=${value//$'\t'/\\t}
value=${value//$'\302\205'/\\u0085}
value=${value//$'\342\200\250'/\\u2028}
value=${value//$'\342\200\251'/\\u2029}
[[ -z $(printf '%s' "$value" | LC_ALL=C tr -d '\40-\176') ]] || refuse 'value=unsupported_bytes'
# anfra 0.25.0 reads ${NAME} in any value from its environment and turns $${
# into ${, so a credential holding either would not reach the warehouse as is.
[[ $value != *"\${"* ]] || refuse 'value=environment_reference'
{
  cat "$work/template"
  printf '      %s: "%s"\n' "$key" "$value"
} > "$work/data_sources.yml"
unset value
chmod 0600 "$work/data_sources.yml"
mv -fT -- "$work/data_sources.yml" "$output/data_sources.yml"
rm -rf -- "$work"
trap - EXIT
exec "$@"
