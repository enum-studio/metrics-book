# syntax=docker/dockerfile:1.20.0@sha256:26147acbda4f14c5add9946e2fd2ed543fc402884fd75146bd342a7f6271dc1d
FROM node:24-slim@sha256:be8204d4bd327363357f532187b752ff62759c31bedf98e9e18fc08c9cbd605c AS node
FROM ghcr.io/astral-sh/uv:0.12.8@sha256:d1cbaeadc234fe19c0d93daabcf5e98738cd93c6d1dd4918ef6aa30735feb23a AS uv
FROM ghcr.io/holistics/anfra:0.31.0-rc.2@sha256:476381aad647ac08193caeb08aa2b799226ac4517a8f2726b95b5c08b94a9aa8 AS anfra
FROM ghcr.io/cerbos/cerbos:0.58.0@sha256:ef8fcc8b7a1b67fab17023113947b8f549a6225abca6cd693725242ad09322b4 AS cerbos
# The ducklake extension the jobs image bakes (stack/runner/Dockerfile), for the
# same DuckDB, pinned by the same digests: the evals build marts in a lake and
# never fetch an extension.
FROM scratch AS ducklake_archive_amd64
ADD --checksum=sha256:3c8d4b154527efd2ccf07e2f0294003cfcfd7087543ba667faafd9ae41c3f704 --chmod=0644 \
  https://extensions.duckdb.org/v2.0.1/linux_amd64/ducklake.duckdb_extension.gz /ducklake.duckdb_extension.gz
FROM scratch AS ducklake_archive_arm64
ADD --checksum=sha256:ee394c449de66f72ab5b4133dda390f3e6d65511a4acff6d5ca1f8f797b143a2 --chmod=0644 \
  https://extensions.duckdb.org/v2.0.1/linux_arm64/ducklake.duckdb_extension.gz /ducklake.duckdb_extension.gz
# The stage is named by the target architecture, so no tag can be read here.
# hadolint ignore=DL3006
FROM ducklake_archive_${TARGETARCH} AS ducklake_archive
FROM python:3.13-slim@sha256:d98cc29d3266e535dd9da1099688d9cb3ca4753813571e071763d17725460962 AS ducklake_extension
ARG TARGETARCH
SHELL ["/bin/bash", "-e", "-o", "pipefail", "-c"]
RUN --mount=from=ducklake_archive,target=/archive \
  case "$TARGETARCH" in \
    amd64) sum=7a406c72e7783a1b862f7536b5553df978453bd5e2215274e0044ffcc2ca988d ;; \
    arm64) sum=7aeafc8d5c556c76a12e024ccad629d76cf6083c82cdf2a0e40d39d18bf7689c ;; \
    *) echo "no DuckLake extension pinned for $TARGETARCH" >&2; exit 1 ;; \
  esac \
  && mkdir /out \
  && gzip -dc /archive/ducklake.duckdb_extension.gz > /out/ducklake.duckdb_extension \
  && echo "$sum  /out/ducklake.duckdb_extension" | sha256sum --check -
FROM python:3.13-slim@sha256:d98cc29d3266e535dd9da1099688d9cb3ca4753813571e071763d17725460962 AS evaluator_tools
COPY --from=node /usr/local/ /usr/local/
COPY --from=uv /uv /usr/local/bin/uv
COPY --from=anfra /usr/local/bin/anfra /usr/local/bin/anfra
COPY --from=cerbos /cerbos /usr/local/bin/cerbos
RUN printf 'Types: deb\nURIs: https://snapshot.debian.org/archive/debian/20261101T000000Z/\nSuites: trixie\nComponents: main\nSigned-By: /usr/share/keyrings/debian-archive-keyring.gpg\n' > /etc/apt/sources.list.d/debian.sources \
    && apt-get update && apt-get install -y --no-install-recommends git=1:2.47.3-0+deb13u1 ca-certificates=20250419+deb13u1 libatomic1=14.2.0-19 \
    && rm -rf /var/lib/apt/lists/* \
    && useradd --uid 1000 --create-home agent \
    && git config --system --add safe.directory /work \
    && printf '#!/bin/sh\nexec /usr/bin/git -c core.fsmonitor= -c core.hooksPath=/dev/null "$@"\n' > /usr/local/bin/git \
    && chmod 755 /usr/local/bin/git
# Root owns the folders (0755) and the file (0444), so the agent cannot replace it.
ARG TARGETARCH
RUN mkdir -p "/opt/duckdb/extensions/v2.0.1/linux_${TARGETARCH}" \
    && chmod 0755 /opt/duckdb /opt/duckdb/extensions /opt/duckdb/extensions/v2.0.1 \
      "/opt/duckdb/extensions/v2.0.1/linux_${TARGETARCH}"
COPY --from=ducklake_extension --chown=0:0 --chmod=0444 /out/ducklake.duckdb_extension \
  /opt/duckdb/extensions/v2.0.1/linux_${TARGETARCH}/ducklake.duckdb_extension
ENV MB_DUCKDB_EXTENSION_DIR=/opt/duckdb/extensions
WORKDIR /opt/eval-tools
COPY stack/agent_evals/package.json stack/agent_evals/package-lock.json ./
RUN npm ci --no-audit --no-fund
ENV PATH="/opt/eval-tools/node_modules/.bin:${PATH}"
WORKDIR /opt/core
COPY pyproject.toml uv.lock package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/cli/pyproject.toml apps/cli/pyproject.toml
COPY stack/runner/pyproject.toml stack/runner/pyproject.toml
COPY apps/api/package.json apps/api/package.json
COPY apps/docs/package.json apps/docs/package.json
COPY apps/site/package.json apps/site/package.json
COPY packages/tokens/package.json packages/tokens/package.json
RUN uv sync --frozen --all-packages --no-install-workspace \
    && pnpm install --frozen-lockfile
# Apart from the source, so it rebuilds only when the package declarations,
# the dbt project or the reviewed template lock change.
FROM evaluator_tools AS dbt_cache
WORKDIR /opt/eval-deps
COPY apps/cli/src/metrics_book/assets/project/transform_packages.yml /opt/eval-deps/base.yml
COPY templates/ecommerce/template.yml /opt/eval-deps/template.yml
COPY apps/cli/src/metrics_book/assets/project/transform_dbt_project.yml transform/dbt_project.yml
COPY templates/ecommerce/transform/package-lock.yml transform/package-lock.yml
RUN /opt/core/.venv/bin/python -c 'import yaml; from pathlib import Path; p=Path("transform"); d=yaml.safe_load(Path("/opt/eval-deps/base.yml").read_text()); d["packages"][:0] = reversed(yaml.safe_load(Path("/opt/eval-deps/template.yml").read_text())["hub_packages"]); (p/"packages.yml").write_text(yaml.safe_dump(d))' \
    && cp transform/package-lock.yml /tmp/package-lock.yml \
    && /opt/core/.venv/bin/python -m dbt.cli.main deps --project-dir transform \
    && { cmp -s /tmp/package-lock.yml transform/package-lock.yml \
      || { echo "dbt deps changed reviewed package-lock.yml" >&2; exit 1; }; }
FROM evaluator_tools AS evaluator_base
COPY . .
RUN uv sync --frozen --all-packages --no-editable
FROM evaluator_base AS dbt_packages
COPY --from=dbt_cache /opt/eval-deps/transform /opt/eval-deps/transform
WORKDIR /opt/eval-cache
# The reviewed lock is never replaced: the cached packages are used only when
# they were installed from that exact lock, and their checkouts are verified.
RUN /opt/core/.venv/bin/python -c 'from metrics_book.agent_evals.setup import prepare; prepare()' \
    && /opt/core/.venv/bin/python -c 'import yaml; from pathlib import Path; assert yaml.safe_load(Path("transform/packages.yml").read_text()) == yaml.safe_load(Path("/opt/eval-deps/transform/packages.yml").read_text()), "cached dbt dependencies differ from prepared project"' \
    && { cmp -s transform/package-lock.yml /opt/eval-deps/transform/package-lock.yml \
      || { echo "cached dbt packages were not installed from the reviewed package-lock.yml" >&2; exit 1; }; } \
    && cp -a /opt/eval-deps/transform/dbt_packages transform/ \
    && /opt/core/.venv/bin/python -m metrics_book.dbt_packages /opt/eval-cache/transform \
    && /opt/core/.venv/bin/python -c 'from pathlib import Path; from metrics_book.agent_evals.offline_packages import build_mirrors; build_mirrors(Path("/opt/eval-cache/transform"), Path("/opt/eval-cache/git"))'
# The mirror and its URL mappings belong to the image, never the graded tree.
FROM evaluator_base
COPY --from=dbt_packages /opt/eval-cache /opt/eval-cache
WORKDIR /opt/eval-cache
RUN /opt/core/.venv/bin/python /opt/core/stack/agent_evals/warm_cache.py
# The graders link ~/.anfra/sidecars to this read-only folder, so it holds
# every sidecar `anfra serve` starts: node (validate) and canal-query (ingest).
WORKDIR /opt/anfra-bootstrap
RUN export ANFRA_HOME=/opt/anfra-runtime ANFRA_NO_UPDATE_NOTIFIER=1 ANFRA_QUERY_CACHE_ENABLED=0 \
    && anfra validate \
    && anfra ingest \
    && for sidecar in anfra-node anfra-canal; do \
         ls /opt/anfra-runtime/sidecars/"$sidecar"-* > /dev/null \
           || { echo "anfra did not unpack $sidecar" >&2; exit 1; }; \
       done \
    && chmod -R a+rX /opt/anfra-runtime
RUN chmod 0711 /usr/local/bin/uv /opt/core/.venv/bin/ruff "$(readlink -f /opt/core/.venv/bin/python)" "$(readlink -f /usr/bin/git)" "$(readlink -f /usr/local/bin/node)" /usr/local/bin/anfra /usr/local/bin/cerbos "$(readlink -f /bin/sh)" "$(readlink -f /usr/bin/env)" \
    && python -c 'import hashlib,json; from pathlib import Path; p=Path("/opt/eval-cache/validators.sha256"); p.write_text(json.dumps({str(b): {"sha256": hashlib.sha256(b.read_bytes()).hexdigest(), "size": b.stat().st_size} for b in (Path("/usr/local/bin/anfra"),Path("/usr/local/bin/cerbos"))})); p.chmod(0o444)'
# Unreadable SDK executables stay non-dumpable across exec, protecting parent pipes.
RUN python -c 'from pathlib import Path; files=[p for p in Path("/opt/eval-tools").rglob("*") if p.is_file() and p.stat().st_mode & 0o111 and ".so" not in p.name and p.open("rb").read(4)==b"\x7fELF"]; [p.chmod(0o711) for p in files]; Path("/usr/local/bin/codex-native").symlink_to(next(p for p in files if p.name=="codex")); Path("/opt/eval-cache/agent-executables").write_text("\n".join(map(str,files)))' \
    && chmod 0444 /opt/eval-cache/agent-executables
ENV PATH="/opt/core/.venv/bin:/opt/core/node_modules/.bin:${PATH}" \
    HOME=/home/agent PYTHONDONTWRITEBYTECODE=1 UV_OFFLINE=1 ANFRA_NO_UPDATE_NOTIFIER=1 ANFRA_QUERY_CACHE_ENABLED=0
USER 1000:1000
WORKDIR /work
