# syntax=docker/dockerfile:1.20.0@sha256:26147acbda4f14c5add9946e2fd2ed543fc402884fd75146bd342a7f6271dc1d
# The core's development environment for a Linux host that has only Docker
# and git: the devcontainer's base image, a Docker daemon of its own
# (docker-in-docker), the Node the API ships with, the locked Codex CLI for
# policy tests, and the tools from stack/dev/setup.sh, with Chromium's system
# libraries for the browser tests. Commands: stack/dev/README.md.
FROM node:24.24.0-trixie-slim@sha256:fc3d17e5f2086c620cceb5410af6a7b1e44e6e3079865fbd991101784c896fe6 AS node

FROM node AS codex_tools
WORKDIR /opt/codex-tools
COPY stack/agent_evals/package.json stack/agent_evals/package-lock.json ./
RUN npm ci --include=optional --ignore-scripts --no-audit --no-fund
RUN --network=none version=$(node --print 'require("./package-lock.json").packages["node_modules/@openai/codex"].version') \
    && test "$(node_modules/.bin/codex --version)" = "codex-cli $version"

FROM mcr.microsoft.com/devcontainers/python:3.13-bookworm@sha256:ac334d90ca71f23b58820c90a440b400d175b77d642d312cf67ff0cc9cb2056d
SHELL ["/bin/bash", "-o", "pipefail", "-c"]
USER 0:0

# Docker's and PostgreSQL's own apt repositories, their signing keys checked
# by fingerprint. psql runs the documented recovery procedure in the restore
# tests, against the stack's Postgres 18. qemu-user-static emulates arm64 for
# the security tests that run linux/arm64; Debian keeps only the newest
# bookworm-security version, so its pin follows that suite.
RUN install -m 0755 -d /etc/apt/keyrings \
    && curl --fail --silent --show-error --location https://download.docker.com/linux/debian/gpg \
      --output /etc/apt/keyrings/docker.asc \
    && gpg --show-keys --with-colons /etc/apt/keyrings/docker.asc \
      | grep --quiet --line-regexp 'fpr:::::::::9DC858229FC7DD38854AE2D88D81803C0EBFCD88:' \
    && printf 'Types: deb\nURIs: https://download.docker.com/linux/debian\nSuites: bookworm\nComponents: stable\nSigned-By: /etc/apt/keyrings/docker.asc\n' \
      > /etc/apt/sources.list.d/docker.sources \
    && curl --fail --silent --show-error --location https://www.postgresql.org/media/keys/ACCC4CF8.asc \
      --output /etc/apt/keyrings/pgdg.asc \
    && test "$(gpg --show-keys --with-colons /etc/apt/keyrings/pgdg.asc | grep '^fpr:')" \
      = 'fpr:::::::::B97B0AFCAA1A47F044F244A07FCC7D46ACCC4CF8:' \
    && printf 'Types: deb\nURIs: https://apt.postgresql.org/pub/repos/apt\nSuites: bookworm-pgdg\nComponents: main\nSigned-By: /etc/apt/keyrings/pgdg.asc\n' \
      > /etc/apt/sources.list.d/pgdg.sources \
    && apt-get update \
    && apt-get install --yes --no-install-recommends \
      qemu-user-static=1:7.2+dfsg-7+deb12u18+b3 \
      postgresql-client-18=18.7-1.pgdg12+5 \
      postgresql-client-common=297.pgdg12+1 \
      libpq5=19.0-2.pgdg12+1 \
      docker-ce=5:29.10.0-1~debian.12~bookworm \
      docker-ce-cli=5:29.10.0-1~debian.12~bookworm \
      containerd.io=2.4.2-4~debian.12~bookworm \
      docker-buildx-plugin=0.39.1-1~debian.12~bookworm \
      docker-compose-plugin=5.8.0-1~debian.12~bookworm \
    && rm -rf /var/lib/apt/lists/* \
    && usermod --append --groups docker vscode

COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=node /usr/local/lib/node_modules /usr/local/lib/node_modules
COPY --from=codex_tools /opt/codex-tools/node_modules/@openai/ /opt/codex-tools/node_modules/@openai/
RUN ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
    && ln -s ../lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx \
    && ln -s ../lib/node_modules/corepack/dist/corepack.js /usr/local/bin/corepack \
    && ln -s /opt/codex-tools/node_modules/@openai/codex/bin/codex.js /usr/local/bin/codex

# ~/.cache is a volume at run time, so corepack keeps pnpm outside it. pnpm 11
# reads only pnpm_config_*; without it the store follows the working
# directory's file system, and a second install in one clone refuses to purge.
ENV PATH=/home/vscode/.local/bin:$PATH \
    LANG=C.UTF-8 \
    COREPACK_HOME=/home/vscode/.local/share/corepack \
    COREPACK_ENABLE_DOWNLOAD_PROMPT=0 \
    pnpm_config_store_dir=/home/vscode/.cache/pnpm-store
COPY --chmod=0755 stack/dev/test-entrypoint.sh /usr/local/bin/mb-test-entrypoint
COPY --chmod=0755 stack/dev/test-janitor.sh /usr/local/bin/mb-test-janitor
# The inner daemon's settings: BuildKit's cache cap (stack/dev/README.md).
COPY --chmod=0644 stack/dev/test-daemon.json /etc/docker/daemon.json
# vscode (1000:1000) owns the tools; the entrypoint starts dockerd through the
# base image's passwordless sudo, as the devcontainer's docker-in-docker does.
COPY --chown=1000:1000 .node-version package.json pnpm-lock.yaml /opt/setup/
COPY --chown=1000:1000 apps/web/package.json /opt/setup/apps/web/package.json
COPY --chown=1000:1000 stack/dev/setup.sh /opt/setup/stack/dev/setup.sh
USER 1000:1000
RUN --network=none codex execpolicy check --help > /dev/null
RUN bash /opt/setup/stack/dev/setup.sh --tools-only

# Host-launch tests resolve the standalone Compose executable on PATH.
USER 0:0
RUN --network=none /usr/bin/ln -s /usr/libexec/docker/cli-plugins/docker-compose /usr/local/bin/docker-compose
USER 1000:1000
RUN --network=none docker-compose version

# Chromium is told nothing about network changes, which the inner Docker
# daemon makes whenever a run starts a stack (stack/dev/chromium-quiet-network.c).
# It is preloaded by /etc/ld.so.preload, so no environment variable reaches a
# test, and a Chromium started with a cleaned environment gets it too. The
# build proves it refuses a routing netlink socket to Chromium's binary
# names and to no other name, and leaves Chromium's other netlink sockets.
USER 0:0
COPY stack/dev/chromium-quiet-network.c /opt/setup/stack/dev/chromium-quiet-network.c
RUN --network=none gcc -shared -fPIC -O2 -Wall -Wextra -Werror \
      -o /usr/local/lib/chromium-quiet-network.so \
      /opt/setup/stack/dev/chromium-quiet-network.c -ldl \
    && mkdir /tmp/probe \
    && printf '%s\n' '#include <linux/netlink.h>' '#include <stdlib.h>' \
      '#include <sys/socket.h>' \
      'int main(int count, char **names) {' \
      '  int protocol = count > 1 ? atoi(names[1]) : NETLINK_ROUTE;' \
      '  return socket(AF_NETLINK, SOCK_RAW, protocol) < 0;' \
      '}' > /tmp/probe/probe.c \
    && gcc -o /tmp/probe/chrome /tmp/probe/probe.c \
    && cp /tmp/probe/chrome /tmp/probe/chrome-headless-shell \
    && cp /tmp/probe/chrome /tmp/probe/headless_shell \
    && cp /tmp/probe/chrome /tmp/probe/node \
    && /tmp/probe/chrome \
    && echo /usr/local/lib/chromium-quiet-network.so > /etc/ld.so.preload \
    && ! /tmp/probe/chrome \
    && ! /tmp/probe/chrome-headless-shell \
    && ! /tmp/probe/headless_shell \
    && /tmp/probe/chrome 15 \
    && /tmp/probe/node \
    && rm /tmp/probe/probe.c /tmp/probe/chrome /tmp/probe/chrome-headless-shell \
      /tmp/probe/headless_shell /tmp/probe/node \
    && rmdir /tmp/probe
USER 1000:1000

ENTRYPOINT ["/usr/local/bin/mb-test-entrypoint"]
CMD ["sleep", "infinity"]
