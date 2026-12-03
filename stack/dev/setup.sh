#!/usr/bin/env bash
# Sets up a checkout of the core for development: the tools it needs, then its
# Python and Node dependencies. The devcontainer runs it once the container
# exists, and it is the setup script of a cloud agent's environment (Claude
# Code, Codex, Cursor). Run it again any time: it installs only what is
# missing. With --tools-only it installs the tools and stops before the
# dependencies, as the test image (stack/dev/test.Dockerfile) does at build.
set -euo pipefail

tools_only=no
case "${1:-}" in
  "") ;;
  --tools-only) tools_only=yes ;;
  *)
    printf 'setup.sh: unknown argument %s; the only option is --tools-only\n' "$1" >&2
    exit 2
    ;;
esac

UV_VERSION=0.12.8
SOPS_VERSION=3.13.3
AGE_VERSION=1.3.2

say() {
  printf 'setup.sh: %s\n' "$*" >&2
}

have() {
  command -v "$1" > /dev/null 2>&1
}

# The major of a version such as v24.11.0 or 11.17.0; empty stays empty.
major_of() {
  local version=${1#v}
  printf '%s' "${version%%.*}"
}

bin_dir="$HOME/.local/bin"
case ":$PATH:" in
  *":$bin_dir:"*) bin_dir_on_path=yes ;;
  *) bin_dir_on_path=no ;;
esac
mkdir -p "$bin_dir"
export PATH="$bin_dir:$PATH"

# Folders this run makes for a download, removed however it ends.
temporary=()
trap 'if [ ${#temporary[@]} -gt 0 ]; then rm -r -- "${temporary[@]}"; fi' EXIT

repository_root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
cd "$repository_root"

# The SHA-256 of each release file for this machine. A download is checked
# against it, so a changed file stops the setup.
os=$(uname -s)
case "$(uname -m)" in
  x86_64 | amd64)
    arch=amd64
    sops_sha256=e5bec3346a873ae91d871550f3e698c1aad962aff462a080e40f25fde17fef6b
    age_sha256=cbe24006683f8eb669266162894b9a522a1af52f2665fbc63a4bb032ed26ac10
    ;;
  aarch64 | arm64)
    arch=arm64
    sops_sha256=53b0abacd38ef1b12a66d6c100956691b9cefce018d91f81e73ddf7438b94d77
    age_sha256=6b8dc4333c53a5a57c9e5834e3a48f92605d7154014cd07269ff3327db5d37f4
    ;;
  *)
    say "unsupported machine type $(uname -m)"
    exit 1
    ;;
esac

# Downloads $1 to $3 and refuses it unless its SHA-256 is $2.
download_checked() {
  curl --fail --silent --show-error --location --output "$3" "$1"
  if ! echo "$2  $3" | sha256sum --check --quiet -; then
    say "$1 does not match its pinned checksum"
    exit 1
  fi
}

# Off Linux the tools come from Homebrew; on Linux, from their release pages.
install_with_brew() {
  if ! have brew; then
    say "$1 is missing and Homebrew is not installed; install $1 and run this again"
    exit 1
  fi
  brew install "$1"
}

if ! have uv; then
  say "installing uv $UV_VERSION"
  curl --fail --silent --show-error --location "https://astral.sh/uv/$UV_VERSION/install.sh" |
    env UV_NO_MODIFY_PATH=1 sh
fi

if ! have sops; then
  say "installing sops $SOPS_VERSION"
  if [ "$os" = Linux ]; then
    download_checked \
      "https://github.com/getsops/sops/releases/download/v$SOPS_VERSION/sops-v$SOPS_VERSION.linux.$arch" \
      "$sops_sha256" "$bin_dir/sops"
    chmod 0755 "$bin_dir/sops"
  else
    install_with_brew sops
  fi
fi

if ! have age; then
  say "installing age $AGE_VERSION"
  if [ "$os" = Linux ]; then
    scratch=$(mktemp -d)
    temporary+=("$scratch")
    download_checked \
      "https://github.com/FiloSottile/age/releases/download/v$AGE_VERSION/age-v$AGE_VERSION-linux-$arch.tar.gz" \
      "$age_sha256" "$scratch/age.tar.gz"
    tar --extract --gzip --file "$scratch/age.tar.gz" --directory "$scratch"
    install -m 0755 "$scratch/age/age" "$scratch/age/age-keygen" "$bin_dir"
  else
    install_with_brew age
  fi
fi

# The restore tests run the documented recovery procedure, which uses psql.
# It needs root on Linux and is keg-only in Homebrew, so this only names it;
# stack/dev/test.Dockerfile installs it for the test image.
if ! have psql; then
  if [ "$os" = Linux ]; then
    say "psql is missing, which the restore tests need: install postgresql-client-18 from apt.postgresql.org"
  else
    say "psql is missing, which the restore tests need: brew install postgresql@18 && brew link --force postgresql@18"
  fi
fi

# Node's major is the one in .node-version.
node_wanted=$(major_of "$(< .node-version)")
node_found=
if have node; then
  node_found=$(node --version)
fi
if [ "$(major_of "$node_found")" != "$node_wanted" ]; then
  say "Node $node_wanted is needed, found ${node_found:-none}: install Node $node_wanted" \
    "(nvm, fnm and Homebrew's node@$node_wanted all work) and run this again"
  exit 1
fi

# pnpm's version is the one the root package.json pins. Corepack asks before it
# downloads pnpm, and nobody answers inside this script, so it is told not to
# ask: for the corepack shims that run `pnpm --version` and `pnpm install` below,
# as well as for `corepack enable`.
pnpm_pinned=$(node --print "require('./package.json').packageManager.split('@')[1]")
pnpm_wanted=$(major_of "$pnpm_pinned")
export COREPACK_ENABLE_DOWNLOAD_PROMPT=0

if ! have pnpm; then
  say "installing pnpm $pnpm_pinned"
  if have corepack; then
    corepack enable --install-directory "$bin_dir" pnpm
  else
    npm install --global "pnpm@$pnpm_pinned"
  fi
fi

pnpm_found=$(pnpm --version)
if [ "$(major_of "$pnpm_found")" != "$pnpm_wanted" ]; then
  say "pnpm $pnpm_wanted is needed, found $pnpm_found: run" \
    "corepack enable --install-directory \"$bin_dir\" pnpm" \
    "or npm install --global pnpm@$pnpm_pinned, and run this again"
  exit 1
fi

# Chromium's system libraries for the browser tests, at the Playwright version
# apps/web pins. They need root, so a Linux host gets them once, through
# passwordless sudo; the test image gets them at build. The Playwright that
# lists them is the one pnpm-lock.yaml records: npm installs it without running
# its scripts, and none of it runs until every package npm placed matches its
# integrity there.
playwright_pinned=$(node --print "require('./apps/web/package.json').devDependencies['@playwright/test']")
playwright_marker=/usr/local/share/metrics-book/playwright-deps-$playwright_pinned
if [ "$os" = Linux ] && [ ! -e "$playwright_marker" ]; then
  playwright_scratch=$(mktemp -d)
  temporary+=("$playwright_scratch")
  npm install --silent --ignore-scripts --no-audit --no-fund \
    --prefix "$playwright_scratch" "playwright@$playwright_pinned"
  node - "$playwright_scratch/package-lock.json" pnpm-lock.yaml << 'EOF'
const { readFileSync } = require("node:fs");
const [installed, lock] = process.argv.slice(2);
const packages = JSON.parse(readFileSync(installed, "utf8")).packages;
const pnpm = readFileSync(lock, "utf8");
const literal = (text) => text.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
for (const [path, entry] of Object.entries(packages)) {
  if (path === "") continue;
  const id = `${path.replace(/^.*node_modules\//, "")}@${entry.version}`;
  const pinned = pnpm.match(
    new RegExp(`\\n  ${literal(id)}:\\n    resolution: \\{integrity: (\\S+)\\}`),
  )?.[1];
  if (!pinned || entry.integrity !== pinned) {
    console.error(`setup.sh: ${id} does not match its integrity in pnpm-lock.yaml`);
    process.exit(1);
  }
}
EOF
  playwright=$playwright_scratch/node_modules/.bin/playwright
  # --reset-timestamp: a cached sudo login does not count, since Playwright's
  # own sudo would prompt once it expires.
  if [ "$(id -u)" = 0 ]; then
    as_root=()
  elif sudo --non-interactive --reset-timestamp true 2> /dev/null; then
    as_root=(sudo --non-interactive)
  else
    as_root=(none)
  fi
  if [ "${as_root[*]}" = none ]; then
    say "Chromium's system libraries are missing, which the browser tests need," \
      "and installing them needs root: run this script once with sudo," \
      "or as a user with passwordless sudo"
  else
    say "installing Chromium's system libraries for Playwright $playwright_pinned"
    # Playwright runs apt-get through sudo itself when it is not root.
    "$playwright" install-deps chromium
    "${as_root[@]}" install -D -m 0644 /dev/null "$playwright_marker"
  fi
fi

# A devcontainer's Docker daemon (the docker-in-docker feature) serves only
# development and tests, so it gets the test image's daemon settings: build
# cache capped, container logs rotated, and the label that lets mb dev clean
# remove anonymous volumes (stack/dev/README.md). Settings already in the file
# stay unless these name them. dockerd reads the file when the container next
# starts.
docker_init=/usr/local/share/docker-init.sh
daemon_json=/etc/docker/daemon.json
if [ "$os" = Linux ] && [ -x "$docker_init" ]; then
  wanted=$(
    node - stack/dev/test-daemon.json "$daemon_json" << 'EOF'
const { existsSync, readFileSync } = require("node:fs");
const [wanted, current] = process.argv.slice(2);
const settings = existsSync(current) ? JSON.parse(readFileSync(current, "utf8")) : {};
// Objects such as builder and log-opts merge key by key; lists such as labels
// keep what is there and add what is missing.
const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const merge = (have, add) => {
  if (Array.isArray(have) && Array.isArray(add))
    return [...have, ...add.filter((item) => !have.includes(item))];
  if (!isObject(have) || !isObject(add)) return add;
  const merged = { ...have };
  for (const [key, value] of Object.entries(add)) merged[key] = merge(have[key], value);
  return merged;
};
process.stdout.write(JSON.stringify(merge(settings, JSON.parse(readFileSync(wanted, "utf8"))), null, 2));
EOF
  )
  if [ "$wanted" != "$(cat "$daemon_json" 2> /dev/null)" ]; then
    if [ "$(id -u)" = 0 ]; then
      daemon_root=()
    else
      daemon_root=(sudo --non-interactive)
    fi
    if printf '%s' "$wanted" | "${daemon_root[@]}" install -D -m 0644 /dev/stdin "$daemon_json"; then
      say "wrote $daemon_json from stack/dev/test-daemon.json; it applies when the devcontainer restarts"
    else
      say "cannot write $daemon_json: copy stack/dev/test-daemon.json there as root, then restart the devcontainer"
    fi
  fi
fi

if [ "$tools_only" = yes ]; then
  say "tools ready: uv, sops, age, node, pnpm and Chromium's system libraries"
  exit 0
fi

uv sync
pnpm install --frozen-lockfile

# The browsers themselves, at the version each Playwright pins: the Python one
# the runner's tests launch and the Node one the API and web tests launch. They
# go to Playwright's default folder, which the tests name; an installed browser
# is not downloaded again.
uv run --quiet playwright install chromium
pnpm --dir apps/web exec playwright install chromium

# mb check runs Cerbos and anfra without a network, so the images stack/compose.yml
# pins for them must be local before the first check, also on a fresh engine.
if have docker && docker info > /dev/null 2>&1; then
  for image in $(uv run --quiet python -I -c 'from pathlib import Path
from metrics_book.dev.images import base_images
pins = base_images(Path("stack/compose.yml"))
print(pins["cerbos"], pins["anfra"])'); do
    if ! docker image inspect "$image" > /dev/null 2>&1; then
      say "pulling $image"
      docker pull --quiet "$image" > /dev/null
    fi
  done
else
  say "Docker is not running: start it and run this again, since mb check needs the Cerbos and anfra images"
fi

if [ "$bin_dir_on_path" = no ]; then
  say "the tools are in $bin_dir, which is not on your PATH; add it"
fi
say "ready: uv run mb dev up starts the stack"
