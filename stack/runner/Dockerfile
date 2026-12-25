# syntax=docker/dockerfile:1.20.0@sha256:26147acbda4f14c5add9946e2fd2ed543fc402884fd75146bd342a7f6271dc1d
#
# The jobs image, metrics-book-jobs, which serve_init runs too. The build
# context is the repository root:
#
#   docker build -f stack/runner/Dockerfile --build-arg GIT_SHA=$(git rev-parse HEAD) \
#     -t metrics-book-jobs .
#
# Dockerfile.dockerignore beside this file keeps the context to the uv
# workspace, the two Python packages, the template library the CLI's wheel
# carries and the secrets entrypoint. `mb build`
# layers a project's files onto this image at /project.
#
# Two build arguments exist for the emulated foreign-architecture core of
# stack/tests/jobs_packages_security_test.py, which proves a project's package
# lock installs on both architectures and touches neither: REPORT_BROWSER=without
# leaves the report browser out, and COMPILE_BYTECODE=0 leaves the whole venv,
# the workspace packages included, as source. Under emulation each costs
# minutes of translated CPU. Every other build keeps the defaults.

ARG REPORT_BROWSER=with

FROM ghcr.io/astral-sh/uv:0.12.8@sha256:d1cbaeadc234fe19c0d93daabcf5e98738cd93c6d1dd4918ef6aa30735feb23a AS uv

# PostgreSQL client base digest checked 2026-11-20.
FROM pgvector/pgvector:pg18@sha256:38681dc6eaf55308e2a4c6de392d131652dcfac70e1263e35cd9b5ea3fe39782 AS postgres_tools
# Copy each client's library closure from the same pinned PostgreSQL image.
SHELL ["/bin/bash", "-e", "-o", "pipefail", "-c"]
RUN mkdir -p /out/usr/local/bin \
  && cp /usr/lib/postgresql/18/bin/pg_dump /usr/lib/postgresql/18/bin/pg_restore \
    /usr/lib/postgresql/18/bin/psql /out/usr/local/bin/ \
  && for binary in /out/usr/local/bin/*; do \
    ldd "$binary" | awk '{if ($1 ~ /^\//) print $1; else if ($3 ~ /^\//) print $3}' | \
    while read -r library; do \
      target="$library"; case "$target" in /lib/*|/lib64/*) target="/usr$target";; esac; \
      mkdir -p "/out$(dirname "$target")"; cp -L "$library" "/out$target"; \
    done; \
  done

# Release binaries embed vulnerable Go libraries; keep the source graph locked.
# Pure Go cross-compiles on the build platform, so no target is built under emulation.
FROM --platform=$BUILDPLATFORM golang:1.27.5-bookworm@sha256:d4287285014a0f2664e06158c254c19ac707abbdc2120e66cf6a5b6b6d29ed8f AS secret_tools
ARG TARGETOS TARGETARCH
ENV CGO_ENABLED=0 GOTOOLCHAIN=local GOOS=$TARGETOS GOARCH=$TARGETARCH
WORKDIR /src
COPY stack/runner/tools/go.mod stack/runner/tools/go.sum ./
RUN sha256sum go.mod go.sum > /tmp/modules.sha256 \
  && go mod download && go mod verify \
  && sha256sum --check /tmp/modules.sha256
RUN go build -mod=readonly -trimpath -ldflags="-s -w -buildid= -X github.com/getsops/sops/v3/version.Version=3.13.3" \
    -o /out/sops github.com/getsops/sops/v3/cmd/sops \
  && go build -mod=readonly -trimpath -ldflags="-s -w -buildid= -X main.Version=v1.3.2" \
    -o /out/ filippo.io/age/cmd/age filippo.io/age/cmd/age-keygen \
  && go build -mod=readonly -trimpath -ldflags="-s -w -buildid= -X main.Version=v0.2.51" \
    -o /out/supercronic github.com/aptible/supercronic \
  && sha256sum --check /tmp/modules.sha256

# The DuckLake extension for DuckDB 1.5.6, fetched here at build and never at
# runtime: the archive is pinned by sha256, the decompressed file is checked
# again, and the runner turns autoinstall and autoload off. The digests are the
# ones in stack/runner/ducklake_extension.json, which the local-install check
# and stack/testkit read.
FROM scratch AS ducklake_archive_amd64
ADD --checksum=sha256:38da09c6a8949ff41fdd711d677d5d877f24d93fca5d33e15590f046a86d1214 --chmod=0644 \
  https://extensions.duckdb.org/v1.5.6/linux_amd64/ducklake.duckdb_extension.gz /ducklake.duckdb_extension.gz
FROM scratch AS ducklake_archive_arm64
ADD --checksum=sha256:2adc22ad439044ba11ac96a66529f8ae5091b2601b0a246eeaf29fba3dae4442 --chmod=0644 \
  https://extensions.duckdb.org/v1.5.6/linux_arm64/ducklake.duckdb_extension.gz /ducklake.duckdb_extension.gz
# The stage is named by the target architecture, so no tag can be read here.
# hadolint ignore=DL3006
FROM ducklake_archive_${TARGETARCH} AS ducklake_archive

# Decompressing reads bytes and runs no target code, so it runs on the build platform.
FROM --platform=$BUILDPLATFORM python:3.13-slim@sha256:e48f59cdba69a3cbd9ed2cf0f348d90d45a8d350d98134cf1070bc106ee9ed90 AS ducklake_extension
ARG TARGETARCH
SHELL ["/bin/bash", "-e", "-o", "pipefail", "-c"]
RUN --mount=from=ducklake_archive,target=/archive \
  case "$TARGETARCH" in \
    amd64) sum=ea906a0ffba2dabe96935e8ca19b5214b50640490a27db9139e86c5d369edb64 ;; \
    arm64) sum=f108bf02c7576f8d7aa32a600046edaa006400d63435ad0478fa35c43a27a646 ;; \
    *) echo "no DuckLake extension pinned for $TARGETARCH" >&2; exit 1 ;; \
  esac \
  && mkdir /out \
  && gzip -dc /archive/ducklake.duckdb_extension.gz > /out/ducklake.duckdb_extension \
  && echo "$sum  /out/ducklake.duckdb_extension" | sha256sum --check -

# Debian trixie base digests checked 2026-11-20.
# The third-party dependencies alone. This venv changes only with the lock, so
# its layers stay cached across commits; the chromium stage and the runtime
# take it from here, not from the build stage.
FROM python:3.13-slim@sha256:e48f59cdba69a3cbd9ed2cf0f348d90d45a8d350d98134cf1070bc106ee9ed90 AS deps
COPY --from=uv /uv /usr/local/bin/uv
# Compiled and copied in, so the runtime needs neither uv nor a writable cache;
# the interpreter is the base image's, the same one the runtime has.
ARG COMPILE_BYTECODE=1
ENV UV_COMPILE_BYTECODE=${COMPILE_BYTECODE} \
  UV_LINK_MODE=copy \
  UV_PYTHON_DOWNLOADS=never \
  UV_PROJECT_ENVIRONMENT=/app/.venv
WORKDIR /repo
ARG WAREHOUSE_EXTRA=""
# Only what resolves the lock: the readmes and the CLI's build hook wait for
# the build stage, so a README edit or a release's PYPI.md leaves this layer and
# the chromium stage cached. Cold, an emulated arm64 build spends most of its
# time in these two stages.
COPY pyproject.toml uv.lock ./
COPY apps/cli/pyproject.toml apps/cli/
COPY stack/runner/pyproject.toml stack/runner/
# Third-party dependencies first, so a change to the code reuses this layer.
RUN --mount=type=cache,id=uv-cache,target=/root/.cache/uv \
  set --; if [ -n "$WAREHOUSE_EXTRA" ]; then set -- --extra "$WAREHOUSE_EXTRA"; fi; \
  uv sync --frozen --no-dev --package metrics-book-runner --no-install-workspace "$@"
RUN apt-get update \
  && apt-get install -y --no-install-recommends binutils=2.44-3 \
  && strip --strip-unneeded /app/.venv/lib/python3.13/site-packages/playwright/driver/node \
  && rm -rf /var/lib/apt/lists/*

# The workspace packages, installed into a copy of the dependencies' venv.
FROM deps AS build
# hatchling reads the readme each pyproject names, and the CLI's build hook.
COPY apps/cli/PYPI.md apps/cli/hatch_build.py apps/cli/
COPY stack/runner/README.md stack/runner/
COPY apps/cli/src apps/cli/src
# The CLI's build hook adds the public documents and template library to its wheel.
COPY apps/api/openapi.json apps/api/
COPY apps/docs/src/content/docs/changelog.md apps/docs/src/content/docs/
# The starter mb apps new copies, file by file as assets/public_documents.py lists it.
COPY examples/app-starter/.gitignore examples/app-starter/README.md \
  examples/app-starter/package.json examples/app-starter/tsconfig.json \
  examples/app-starter/
COPY examples/app-starter/project/CODEOWNERS examples/app-starter/project/
COPY examples/app-starter/project/actions/app_starter_receive_order.yml \
  examples/app-starter/project/actions/app_starter_send_order.yml \
  examples/app-starter/project/actions/
COPY examples/app-starter/project/apps/app_starter.yml examples/app-starter/project/apps/
COPY examples/app-starter/src/app.test.ts examples/app-starter/src/app.ts examples/app-starter/src/catalog.ts \
  examples/app-starter/src/config.ts examples/app-starter/src/demo.ts examples/app-starter/src/dev.ts \
  examples/app-starter/src/guests.ts examples/app-starter/src/index.html \
  examples/app-starter/src/money.ts examples/app-starter/src/node.ts examples/app-starter/src/orders.ts \
  examples/app-starter/src/page-checked.ts examples/app-starter/src/page-dom.ts \
  examples/app-starter/src/page-draft.ts examples/app-starter/src/page-list.ts \
  examples/app-starter/src/page-order.ts examples/app-starter/src/page.ts examples/app-starter/src/pretend-supplier.test.ts \
  examples/app-starter/src/pretend-supplier.ts examples/app-starter/src/send.ts examples/app-starter/src/server.ts \
  examples/app-starter/src/store.ts examples/app-starter/src/style.css examples/app-starter/src/supplier.test.ts \
  examples/app-starter/src/supplier.ts \
  examples/app-starter/src/
COPY templates templates
COPY stack/runner/src stack/runner/src
# Local source and public documents can change while the shared uv cache is warm.
RUN --mount=type=cache,id=uv-cache,target=/root/.cache/uv \
  set --; if [ -n "$WAREHOUSE_EXTRA" ]; then set -- --extra "$WAREHOUSE_EXTRA"; fi; \
  uv sync --frozen --no-dev --package metrics-book-runner --no-editable \
    --reinstall-package metrics-book --reinstall-package metrics-book-runner "$@"

# Only what the workspace packages changed leaves the build, in /delta. The
# comparison reads bytes and runs no target code, so it runs on the build
# platform: under emulation an arm64 build spent 680 s here.
FROM --platform=$BUILDPLATFORM python:3.13-slim@sha256:e48f59cdba69a3cbd9ed2cf0f348d90d45a8d350d98134cf1070bc106ee9ed90 AS delta
COPY stack/runner/venv_delta.py /opt/venv_delta.py
RUN --mount=from=deps,source=/app/.venv,target=/opt/deps-venv \
  --mount=from=build,source=/app,target=/app \
  python /opt/venv_delta.py /opt/deps-venv /app/.venv /delta

FROM scratch AS chromium_archive_arm64
ADD --checksum=sha256:92677b97e77ff53aea4b4711b03521179adb880d199b90ba0b838e17273ec5e9 https://cdn.playwright.dev/builds/cft/161.0.8219.4/linux-arm64/chrome-headless-shell-linux-arm64.zip /chromium.zip
FROM scratch AS chromium_archive_amd64
ADD --checksum=sha256:5a72bbd73f9031eaca95a604d8e0c2a88286bf35109f2036928ca28c0152a430 https://cdn.playwright.dev/builds/cft/161.0.8219.4/linux64/chrome-headless-shell-linux64.zip /chromium.zip
# The stage is named by the target architecture, so no tag can be read here.
# hadolint ignore=DL3006
FROM chromium_archive_${TARGETARCH} AS chromium_archive

FROM python:3.13-slim@sha256:e48f59cdba69a3cbd9ed2cf0f348d90d45a8d350d98134cf1070bc106ee9ed90 AS chromium
COPY --from=deps /app/.venv /app/.venv
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/chromium
# Direct headless-shell links, plus fontconfig and fallback faces. Gallium and
# its LLVM closure are build-only dependencies of Debian's GBM package. Only
# the amd64 shell links the ATK bridge; arm64 installs it and never copies it.
# The runtime copies only /out and /opt/chromium from this stage, through
# report_browser, so its apt lists never reach an image.
# hadolint ignore=DL3009
RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    fonts-wqy-zenhei=0.9.45-8 \
    fonts-liberation=1:2.1.5-3 \
    libasound2t64=1.2.14-1+deb13u1 \
    libatk-bridge2.0-0t64=2.56.2-1+deb13u2 \
    libatk1.0-0t64=2.56.2-1+deb13u2 \
    libatomic1=14.2.0-19 \
    libatspi2.0-0t64=2.56.2-1+deb13u2 \
    libdbus-1-3=1.16.2-2 \
    libdrm2=2.4.124-2 \
    libexpat1=2.9.0-1~deb13u1 \
    libfontconfig1=2.15.0-2.3 \
    libgbm1=25.0.7-2+deb13u1 \
    libglib2.0-0t64=2.84.4-3~deb13u5 \
    libnspr4=2:4.36-1 \
    libnss3=2:3.110-1+deb13u5 \
    libudev1=257.13-1~deb13u1 \
    libx11-6=2:1.8.12-1 \
    libxcb1=1.17.0-2+b1 \
    libxcomposite1=1:0.4.6-1 \
    libxdamage1=1:1.1.6-1+b2 \
    libxext6=2:1.3.4-1+b3 \
    libxfixes3=1:6.0.0-2+b4 \
    libxkbcommon0=1.7.0-2 \
    libxrandr2=2:1.5.4-1+b3
COPY --from=chromium_archive /chromium.zip /tmp/chromium.zip
RUN /app/.venv/bin/python -c "import zipfile; zipfile.ZipFile('/tmp/chromium.zip').extractall('/opt/chromium/chromium_headless_shell-1260')" \
  && chmod +x /opt/chromium/chromium_headless_shell-1260/*/chrome-headless-shell \
  && touch /opt/chromium/chromium_headless_shell-1260/INSTALLATION_COMPLETE \
  && rm /tmp/chromium.zip
COPY stack/runner/prepare_chromium.py /opt/prepare_chromium.py
RUN /app/.venv/bin/python /opt/prepare_chromium.py

# The runtime copies the browser from report_browser: the stage above, or with
# REPORT_BROWSER=without two empty folders, so the browser stage never builds.
FROM chromium AS report_browser_with
FROM --platform=$BUILDPLATFORM python:3.13-slim@sha256:e48f59cdba69a3cbd9ed2cf0f348d90d45a8d350d98134cf1070bc106ee9ed90 AS report_browser_without
RUN mkdir /out /opt/chromium
# The stage is picked by a build argument, so no tag can be read here.
# hadolint ignore=DL3006
FROM report_browser_${REPORT_BROWSER} AS report_browser

FROM python:3.13-slim@sha256:e48f59cdba69a3cbd9ed2cf0f348d90d45a8d350d98134cf1070bc106ee9ed90
# Project builds mount pip only for wheel installation; its vendors stay out of runtime.
# The base image ships its standard library without bytecode, and the runtime
# can write none (PYTHONDONTWRITEBYTECODE, a read-only root), so every process
# compiled what it imported: a common set of modules took 845 ms from source
# and 201 ms compiled on amd64, 84 s and 11 s under arm64 emulation.
RUN rm -rf /usr/local/bin/pip /usr/local/bin/pip3 /usr/local/bin/pip3.13 \
  /usr/local/lib/python3.13/site-packages/pip \
  /usr/local/lib/python3.13/site-packages/pip-*.dist-info \
  /usr/local/lib/python3.13/ensurepip/_bundled/pip-*.whl \
  && python3 -I -m compileall -q -j0 /usr/local/lib/python3.13
# Signed immutable sources provide patched C, compression and TLS libraries.
RUN rm -f /etc/apt/sources.list /etc/apt/sources.list.d/* \
  && printf 'Types: deb\nURIs: https://snapshot.debian.org/archive/debian/20261119T000000Z/\nSuites: trixie\nComponents: main\nSigned-By: /usr/share/keyrings/debian-archive-keyring.gpg\n\nTypes: deb\nURIs: https://snapshot.debian.org/archive/debian-security/20261215T210359Z/\nSuites: trixie-security\nComponents: main\nSigned-By: /usr/share/keyrings/debian-archive-keyring.gpg\nCheck-Valid-Until: no\n' > /etc/apt/sources.list.d/debian.sources \
  && apt-get update \
  && apt-get install -y --no-install-recommends \
    libssl3t64=3.5.10-1~deb13u1 \
    openssl=3.5.10-1~deb13u1 \
    openssl-provider-legacy=3.5.10-1~deb13u1 \
    libzstd1=1.5.7+dfsg-1+deb13u1 \
    libc6=2.41-12+deb13u6 \
    libc-bin=2.41-12+deb13u6 \
    zlib1g=1:1.3.dfsg+really1.3.1-1+deb13u1 \
    passwd=1:4.17.5-0+deb13u1 \
    login.defs=1:4.17.5-0+deb13u1 \
  && rm -rf /var/lib/apt/lists/*

ARG GIT_SHA
ENV GIT_SHA=$GIT_SHA \
  PROJECT_ROOT=/project \
  HOME=/nonexistent \
  MARTS_URI=file:///data/marts \
  PATH=/app/.venv/bin:$PATH \
  PYTHONDONTWRITEBYTECODE=1 \
  PYTHONUNBUFFERED=1 \
  LOG_LEVEL=info \
  RUNNER_SHARED_STORE_URIS="file:///data/build file:///data/marts"
# Project steps use uid 1000, which owns build and writes marts through group 1000; the Parquet in them
# stays behind the stores' group boundary. The worker and serve_init use uid
# 1001. Only uid 1001 can change anfra's data source. anfra reads the public,
# password-free manifest through a read-only mount. With /var/tmp and
# /run/lock closed, the root is read-only to these users apart from the volumes
# and /tmp.
RUN groupadd --gid 1000 jobs \
  && useradd --uid 1000 --gid 1000 --no-create-home --home-dir /nonexistent \
    --shell /usr/sbin/nologin jobs \
  && useradd --uid 1001 --gid 1000 --no-create-home --home-dir /nonexistent \
    --shell /usr/sbin/nologin worker \
  && groupadd --gid 1002 report_preview \
  && useradd --uid 1002 --gid 1002 --no-create-home --home-dir /nonexistent \
    --shell /usr/sbin/nologin report_preview \
  && groupadd --gid 1003 sync_worker \
  && useradd --uid 1003 --gid 1003 --no-create-home --home-dir /nonexistent \
    --shell /usr/sbin/nologin sync_worker \
  && groupadd --gid 1004 action_handler \
  && useradd --uid 1004 --gid 1004 --no-create-home --home-dir /nonexistent \
    --shell /usr/sbin/nologin action_handler \
  && groupadd --gid 1005 action_sender \
  && useradd --uid 1005 --gid 1005 --no-create-home --home-dir /nonexistent \
    --shell /usr/sbin/nologin action_sender \
  && groupadd --gid 1006 feed_reader \
  && useradd --uid 1006 --gid 1006 --no-create-home --home-dir /nonexistent \
    --shell /usr/sbin/nologin feed_reader \
  && mkdir -p /data/build /data/marts /data/anfra_config /data/backups /data/kit-preview /project \
  && chown 1000:1000 /data/build && chown 1001:1000 /data/marts \
  && chmod 2770 /data/build && chmod 2750 /data/marts \
  && chown 1001:1000 /data/anfra_config && chmod 0750 /data/anfra_config \
  && chown 1001:1000 /data/backups && chmod 0700 /data/backups \
  && chown 1001:1000 /data/kit-preview && chmod 0700 /data/kit-preview \
  && chmod o-w /var/tmp /run/lock
COPY --from=postgres_tools /out/ /opt/postgres-tools/
# Keep the newer Python base libraries. Fill only the missing dependencies.
RUN cp -a --update=none /opt/postgres-tools/usr/. /usr/ \
  && rm -rf /opt/postgres-tools
COPY --from=secret_tools /out/ /usr/local/bin/
# DuckDB's extension_directory holds v<version>/<platform>/<name>.duckdb_extension.
# Root owns the folders (0755) and the file (0444), so no job user can replace it.
ARG TARGETARCH
RUN mkdir -p "/opt/duckdb/extensions/v1.5.6/linux_${TARGETARCH}" \
  && chmod 0755 /opt/duckdb /opt/duckdb/extensions /opt/duckdb/extensions/v1.5.6 \
    "/opt/duckdb/extensions/v1.5.6/linux_${TARGETARCH}"
COPY --from=ducklake_extension --chown=0:0 --chmod=0444 /out/ducklake.duckdb_extension \
  /opt/duckdb/extensions/v1.5.6/linux_${TARGETARCH}/ducklake.duckdb_extension
ENV MB_DUCKDB_EXTENSION_DIR=/opt/duckdb/extensions
# DuckDB's allocator returns freed memory at once. By default it keeps freed
# pages resident, uncounted by memory_limit, and a scale-1 dbt build held
# 800 MiB of them and was killed in the jobs container (docs/decisions/runner.md).
ENV DUCKDB_JE_MALLOC_CONF=dirty_decay_ms:0,muzzy_decay_ms:0
COPY --from=deps /app/.venv /app/.venv
COPY --chmod=755 stack/secrets/anfra_render.sh /usr/local/bin/anfra_render.sh
RUN --mount=from=report_browser,source=/out,target=/opt/chromium-runtime,ro \
  cp -a --update=none /opt/chromium-runtime/. / && ldconfig
COPY --from=report_browser /opt/chromium /opt/chromium
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/chromium
COPY stack/runner/preview_assets.lock.json /opt/preview-assets/lock.json
COPY stack/runner/fetch_preview_assets.py /opt/fetch_preview_assets.py
RUN /app/.venv/bin/python /opt/fetch_preview_assets.py /opt/preview-assets/lock.json /opt/preview-assets \
  && chmod -R a+rX /opt/chromium /opt/preview-assets \
  && rm /opt/fetch_preview_assets.py
# The workspace packages last, so a code change adds only this small layer.
COPY --from=delta /delta/ /

COPY --chmod=755 stack/secrets/with_secrets.sh /usr/local/bin/with_secrets.sh
# The worker's ambient capabilities must not be altered by set-ID executables.
RUN find / -xdev -perm /6000 ! -path /data/build ! -path /data/marts \
  -exec chmod a-s {} +
# Steps need a readable interpreter so exec restores their own /proc access.
RUN cp "$(readlink -f /app/.venv/bin/python3)" /usr/local/bin/python-step \
  && chmod 0755 /usr/local/bin/python-step \
  && ln -s /usr/local/bin/python-step /app/.venv/bin/python-step
# Unreadable Python keeps inherited credential pipes private from exec onward.
RUN chmod 0711 "$(readlink -f /app/.venv/bin/python3)"
RUN chmod 0711 "$(readlink -f /usr/bin/setpriv)"
WORKDIR /project
USER 1000:1000
# Isolated Python runs before Bash can evaluate a project BASH_ENV as root.
ENTRYPOINT ["/app/.venv/bin/python3", "-I", "-m", "metrics_book_runner.identity", \
  "/usr/local/bin/with_secrets.sh", "jobs", "--"]
CMD ["mbr", "worker", "--with-scheduler"]
