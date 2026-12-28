# syntax=docker/dockerfile:1.20.0@sha256:26147acbda4f14c5add9946e2fd2ed543fc402884fd75146bd342a7f6271dc1d
# check=skip=InvalidDefaultArgInFrom
#
# A project's jobs image, which serve_init runs too: the core's jobs image
# with the project's files in /project, and dbt's manifest parsed at build so
# serve_init can read /project/transform/target/manifest.json before any job
# has run. `mb build` builds it with the project as the build context:
#
#   docker build -f jobs.Dockerfile --build-arg BASE_IMAGE=<the core's jobs image> \
#     --build-arg DBT_PACKAGES_IMAGE=<the core's jobs image> \
#     --build-arg GIT_SHA=<the project's commit> \
#     --build-arg WAREHOUSE_TYPE=<warehouse.type of stack.yml> \
#     --build-arg INFISICAL=<with, when stack.yml names the infisical provider> \
#     -t <name>-jobs:<commit> <project>
#
# jobs.Dockerfile.dockerignore beside this file lets the context hold only
# what is copied below. BASE_IMAGE has no default on purpose, so a build without
# it stops at FROM; the check that flags an empty default is off for that.
ARG BASE_IMAGE
# The image the dbt packages stage runs on, on the build host's own platform: it
# fetches source files only, so a build for another architecture runs its apt
# and git natively (14 s, against 352 s under arm64 emulation). mb build passes
# the core's jobs image, as for BASE_IMAGE; the two-architecture package test
# passes its native core. No default, like BASE_IMAGE.
ARG DBT_PACKAGES_IMAGE
ARG INFISICAL=without

# The pip that installs a project's lock, with its bytecode: the base image ships
# none, and the install runs with -B, so each build compiled pip's 404 modules
# again (pip --version took 1.8 s instead of 0.4 s, 140 s under emulation).
# pip is pure Python, so the build platform compiles it.
FROM --platform=$BUILDPLATFORM python:3.13-slim@sha256:e48f59cdba69a3cbd9ed2cf0f348d90d45a8d350d98134cf1070bc106ee9ed90 AS pip
RUN python3 -I -m compileall -q -j0 /usr/local/lib/python3.13/site-packages/pip

FROM --platform=$BUILDPLATFORM ${DBT_PACKAGES_IMAGE} AS dbt_packages
USER 0:0
RUN printf 'Types: deb\nURIs: https://snapshot.debian.org/archive/debian/20261101T000000Z/\nSuites: trixie\nComponents: main\nSigned-By: /usr/share/keyrings/debian-archive-keyring.gpg\n' > /etc/apt/sources.list.d/debian.sources \
  && apt-get update && apt-get install -y --no-install-recommends git=1:2.47.3-0+deb13u1 \
  && rm -rf /var/lib/apt/lists/*
RUN install -d -o 1000 -g 1000 /project /project/transform
# Only what the lock check and the install read, so a changed model fetches nothing.
# packages.yml can read a variable of dbt_project.yml or vars.yml.
COPY --chown=1000:1000 --parents transform/dbt_project.ym[l] transform/vars.ym[l] transform/packages.ym[l] transform/dependencies.ym[l] transform/package-lock.ym[l] /project/
USER 1000:1000
RUN mkdir -p /project/transform/dbt_packages && \
  if [ -f /project/transform/dbt_project.yml ]; then \
    python -m metrics_book.dbt_packages /project/transform --lock-only && \
    if [ -f /project/transform/package-lock.yml ]; then \
    cp /project/transform/package-lock.yml /tmp/package-lock.yml && \
    HOME=/tmp DBT_SEND_ANONYMOUS_USAGE_STATS=False dbt deps --project-dir /project/transform --log-path /tmp/dbt_logs && \
    if ! cmp -s /tmp/package-lock.yml /project/transform/package-lock.yml; then \
      echo "dbt deps changed reviewed package-lock.yml" >&2; exit 1; \
    fi && \
    python -m metrics_book.dbt_packages /project/transform; \
    fi; \
  fi && find /project/transform/dbt_packages -name .git -prune -exec rm -rf {} +

FROM scratch AS private_state
COPY --chown=1003:1003 --chmod=0700 <<EOF /state/.initialized
private sync state
EOF

# The Infisical CLI, pinned by version and SHA-256 per architecture. BuildKit
# builds a stage only when the image needs it, so a project on sops or env
# fetches nothing and its image has no infisical binary. serve_init runs this
# image too, and its entrypoint never calls the CLI.
FROM scratch AS infisical_archive_amd64
ADD --checksum=sha256:4005a430258df60401ae5288ab0412371f2e56f224ed461758dd2ec83887d556 --chmod=0644 \
  https://github.com/Infisical/cli/releases/download/v0.44.9/cli_0.44.9_linux_amd64.tar.gz /cli.tar.gz
FROM scratch AS infisical_archive_arm64
ADD --checksum=sha256:51d48b2cff6a14dce44090db8a7b16804e9ecea4b6252716009c44495021ca52 --chmod=0644 \
  https://github.com/Infisical/cli/releases/download/v0.44.9/cli_0.44.9_linux_arm64.tar.gz /cli.tar.gz
# The stage is named by the target architecture, so no tag can be read here.
# hadolint ignore=DL3006
FROM infisical_archive_${TARGETARCH} AS infisical_archive

FROM ${BASE_IMAGE} AS infisical_extracted
# /tmp is writable to the base image's user, so this stage needs no root.
RUN --mount=from=infisical_archive,target=/archive \
  mkdir /tmp/out && tar -xzf /archive/cli.tar.gz -C /tmp/out infisical

# What must hold before pip or dbt reads the project. It reads every file, so each
# commit runs it again, and it hands on one empty folder: the steps that mount
# that folder wait for this check, and are cached by what they read themselves.
FROM ${BASE_IMAGE} AS checked_inputs
USER 0:0
# COPY merges a source directory into its destination instead of copying a file.
RUN --mount=type=bind,target=/context /app/.venv/bin/python3 -I - <<'PYTHON'
import json
import pathlib
import stat
lock = pathlib.Path("/context/pipelines/requirements.lock")
if lock.exists() or lock.is_symlink():
    from metrics_book.checks.python_packages import parse_lock
    findings = parse_lock(pathlib.Path("/context")).findings
    if findings:
        for finding in findings:
            print(json.dumps(finding))
        raise SystemExit(1)
for name in ("stack.yml", "secrets.yml", "warehouse_drops.yml"):
    path = pathlib.Path("/context") / name
    try:
        mode = path.lstat().st_mode
    except FileNotFoundError:
        if name == "warehouse_drops.yml":
            continue
        raise
    if not stat.S_ISREG(mode):
        print(json.dumps({"code": "project.input_type", "field": name,
                          "value": "non-file", "rule": "Use a regular file"}))
        raise SystemExit(1)
PYTHON

USER 1000:1000
RUN mkdir /tmp/checked_inputs

# What dbt reads, and nothing else of the project: transform/ and its packages. The
# two stages below build on it, side by side, and Docker's layer cache keeps both
# until a file here or the core image changes. image_dbt refuses a dbt path or a link
# that leaves transform/, which these stages could not see. Set no value that
# changes with each commit in any of the three.
FROM ${BASE_IMAGE} AS dbt_files
USER 1000:1000
# Build-time dbt owns these files so it can write target/ beside the models.
COPY --chown=1000:1000 transform /project/transform
COPY --from=dbt_packages --chown=1000:1000 /project/transform/dbt_packages /project/transform/dbt_packages
RUN --mount=from=checked_inputs,source=/tmp/checked_inputs,target=/tmp/checked_inputs,ro \
  python -m metrics_book.image_dbt paths /project

FROM dbt_files AS parsed_models
ARG WAREHOUSE_TYPE
# dbt needs a profile to parse and never connects, so the profile is a
# stand-in of the project's warehouse type: the manifest records the adapter,
# and the models choose their materialization by it. The runner writes the real
# profile when a job runs. The template's macros read MB_RUN_ID while dbt parses,
# so it is set to a value that names no run. The base image's GIT_SHA is unset:
# the run gives dbt no commit, so a model that reads one fails here, not there.
# A project that has no dbt project yet (just made by mb init) gets no manifest.
RUN <<'SCRIPT'
set -eu
mkdir -p /project/transform/target
if [ ! -f /project/transform/dbt_project.yml ]; then
  echo "transform/ has no dbt_project.yml; this image has no dbt manifest" >&2
  exit 0
fi
case "$WAREHOUSE_TYPE" in
  duckdb) target='type: duckdb, path: ":memory:", config_options: {autoinstall_known_extensions: false, autoload_known_extensions: false, allow_community_extensions: false, disabled_optimizers: statistics_propagation, allow_extension_repositories: forbidden, allow_persistent_secrets: false, lock_configuration: true, allowed_configs: [enable_profiling, profiling_output]}' ;;
  bigquery) target='type: bigquery, method: oauth-secrets, token: stand-in, project: stand-in, dataset: stand-in, location: EU, threads: 1' ;;
  snowflake) target='type: snowflake, account: stand-in, user: stand-in, password: stand-in, database: stand_in, warehouse: stand-in, schema: stand-in, threads: 1' ;;
  *) echo "no stand-in dbt profile for a $WAREHOUSE_TYPE warehouse" >&2; exit 1 ;;
esac
mkdir -p /tmp/dbt_profiles
printf 'metrics_book:\n  target: parse\n  outputs:\n    parse: {%s}\n' "$target" > /tmp/dbt_profiles/profiles.yml
export DBT_PROFILES_DIR=/tmp/dbt_profiles DBT_SEND_ANONYMOUS_USAGE_STATS=False HOME=/tmp
# The nil uuid: the template wants a run's uuid, and no run has this one.
export MB_RUN_ID=00000000-0000-0000-0000-000000000000
unset GIT_SHA
dbt parse --project-dir /project/transform --log-path /tmp/dbt_logs
SCRIPT

# The two answers the compile below needs of stack.yml and access/domains.yml: is a
# domain restricted, and on which warehouse. Another change to either file runs this
# stage again and leaves its output, and so the compile, as it was.
FROM ${BASE_IMAGE} AS compile_inputs
USER 1000:1000
COPY --chmod=u=rwX,go=rX --parents stack.yml access/domains.ym[l] /project/
RUN mkdir /tmp/compile_inputs && \
  python -m metrics_book.image_dbt inputs /project --output /tmp/compile_inputs

# For a project with a restricted domain, its models compiled offline, which is slow:
# catalog/compiled_manifest.json, with the checksum of every file in transform/ it
# was made from. It decides nothing. The api image's model_domains stage holds those
# checksums against the files of its own commit, and makes every refusal there.
FROM dbt_files AS compiled_models
COPY --from=compile_inputs /tmp/compile_inputs/ /tmp/compile_inputs/
RUN mkdir /tmp/compiled_models && \
  env -u GIT_SHA python -m metrics_book.image_dbt compile /project \
    --inputs /tmp/compile_inputs --output /tmp/compiled_models

FROM ${BASE_IMAGE} AS project
# Builds use uid 1000. Compose bootstraps serve_init and jobs as root to upgrade
# store ownership, then enters uid 1001 before secrets or project code.
USER 1000:1000
# First, so a change to any other file reuses the installed packages.
COPY --chown=1000:1000 pipelines /project/pipelines
# Pip reads only the parser's ASCII output, never project-controlled syntax.
# The read-only build mount supplies pip without shipping its vendored packages.
USER 0:0
# The step works in a temporary directory it makes, so WORKDIR cannot name it.
# hadolint ignore=DL3003
RUN --mount=from=checked_inputs,source=/tmp/checked_inputs,target=/tmp/checked_inputs,ro \
  --mount=from=pip,source=/usr/local/lib/python3.13/site-packages/pip,target=/usr/local/lib/python3.13/site-packages/pip,ro \
  set -eu; \
  if [ -e /project/python_packages ] || [ -L /project/python_packages ]; then \
    echo '{"code":"python_packages.target_exists"}' >&2; exit 1; \
  fi; \
  if [ -e /project/pipelines/requirements.lock ] || [ -L /project/pipelines/requirements.lock ]; then \
    canonical=$(mktemp /tmp/mb_requirements.XXXXXX); \
    pip_work=$(mktemp -d /tmp/mb_pip.XXXXXX); \
    trap 'rm -f "$canonical"; rmdir "$pip_work"' EXIT; \
    /app/.venv/bin/python3 -I -B -m metrics_book.checks.python_packages \
      --canonical "$canonical" /project; \
    if [ -s "$canonical" ]; then \
      cd "$pip_work"; \
      /usr/local/bin/python3 -I -B -m pip --isolated install \
      --require-hashes --no-deps --only-binary :all: \
      --index-url https://pypi.org/simple --no-cache-dir --no-compile \
      --target /project/python_packages -r "$canonical"; \
      chmod -R go-w /project/python_packages; \
    fi; \
  fi
USER 1000:1000
# From this commit's files, not from a cached stage: the api build proves the
# compiled models against them.
COPY --chown=1000:1000 transform /project/transform
COPY --from=dbt_files --chown=1000:1000 /project/transform/dbt_packages /project/transform/dbt_packages
COPY --from=parsed_models --chown=1000:1000 /project/transform/target /project/transform/target
# This holds the names of secrets, never a value.
# hadolint ignore=DL3064
ARG SECRET_NAMES
# This holds the names of secrets, never a value.
# hadolint ignore=DL3064
ARG SERVE_INIT_SECRET_NAMES
# The names the secrets manifest gives this container (mb build writes them from
# the core's and the project's active manifests). Sops refuses other stored
# names; Infisical exports only these names. Root's, so the container's
# user cannot change them. rX, not 0644: the parent folders it makes get the
# mode too, and one without the search bit would shut /project.
COPY --chmod=u=rwX,go=rX <<EOF /project/secret_names/jobs
${SECRET_NAMES}
EOF

COPY --chmod=u=rwX,go=rX <<EOF /project/secret_names/serve_init
${SERVE_INIT_SECRET_NAMES}
EOF

# A missing optional list matches nothing; stack.yml keeps this COPY valid.
COPY --chmod=u=rwX,go=rX stack.yml warehouse_drops.ym[l] /project/
COPY --chown=1000:1000 stack.yml /project/stack.yml
# Names only, never a value; the runner reads it to know which values to redact.
COPY --chown=1000:1000 secrets.yml /project/secrets.yml
COPY --chown=1000:1000 jobs /project/jobs
# The catalog reads definitions, not files the job may rewrite. Root owns them
# so the jobs user can read them but cannot change the next catalog snapshot.
COPY --chmod=u=rwX,go=rX semantic /project/semantic
COPY --chmod=u=rwX,go=rX terms /project/terms
# Optional definition roots keep their names; stack.yml always matches.
COPY --chmod=u=rwX,go=rX --parents stack.yml shell.ym[l] styles.cs[s] palette[s] page[s] layout[s] block[s] shel[l] action[s] record[s] connection[s] app[s] handler[s] alert[s] goal[s] /project/
COPY --chown=1000:1000 access /project/access
# Preserve the reviewed bytes and all ownership locations in the catalog tree.
COPY --parents stack.yml syncs.ym[l] .github/CODEOWNER[S] CODEOWNER[S] docs/CODEOWNER[S] /project/
COPY --from=private_state --chown=1003:1003 --chmod=0700 /state/ /data/sync/
COPY --chown=1000:1000 secrets /project/secrets

ARG ANONYMOUS_ACCESS
# The runner reads the same project format: no search provider requires this
# checked file. A closed project's image has no file, including an empty one.
# Byte for byte as checked: a heredoc adds a line, and the definition digest refuses it.
RUN set -e; \
  rm -f /project/access/anonymous.yml; \
  if [ -n "$ANONYMOUS_ACCESS" ]; then \
    printf '%s' "$ANONYMOUS_ACCESS" > /project/access/anonymous.yml; \
  fi
USER 0:0
RUN chown -R 0:0 /project/access && chmod -R go-w /project/access
USER 1000:1000

# Last in this stage: what changes with each commit, so no step above runs again for
# it.
ARG GIT_SHA
ARG SYNC_ENABLED=0
ARG SYNC_DEFINITION_DIGEST
ENV MB_SYNC_ENABLED=${SYNC_ENABLED} \
  SYNC_DEFINITION_DIGEST=${SYNC_DEFINITION_DIGEST}
ARG WAREHOUSE_TYPE
ARG SEARCH_PROVIDER
ARG SEARCH_MODEL
# This holds the provider's name, never a value.
# hadolint ignore=DL3064
ARG SECRETS_PROVIDER
ARG INFISICAL_PROJECT_ID
ARG INFISICAL_ENV
ARG INFISICAL_DOMAIN
# Where the secrets entrypoint reads from and signs in to, from this project's
# stack.yml at the commit mb build was run on: a reviewed change and a new image,
# never a setting of whatever runs compose. None of it is a secret.
# This holds the provider's name, never a value.
# hadolint ignore=DL3064
ENV MB_SECRETS_PROVIDER=${SECRETS_PROVIDER} \
  MB_INFISICAL_PROJECT_ID=${INFISICAL_PROJECT_ID} \
  MB_INFISICAL_ENV=${INFISICAL_ENV} \
  MB_INFISICAL_DOMAIN=${INFISICAL_DOMAIN}
ENV MB_SEARCH_PROVIDER=${SEARCH_PROVIDER} \
  MB_SEARCH_MODEL=${SEARCH_MODEL}
# The project's commit, not the core's: it is what a deploy and mb verify compare.
ENV GIT_SHA=${GIT_SHA} \
  PROJECT_ROOT=/project

# Keep the exact built catalog beside the definitions the worker executes. The
# api image regenerates it from this jobs image and checks the same SHA/digest.
FROM project AS sync_catalog
RUN mkdir -p /tmp/sync_catalog && \
  if [ "$MB_SYNC_ENABLED" = 1 ]; then \
    python -m metrics_book.sync_catalog /project "$GIT_SHA" \
      --output /tmp/sync_catalog --expect-digest "$SYNC_DEFINITION_DIGEST"; \
  fi

# The quality score's in-git checks (docs/specs/2026-11-30-quality-score.md,
# Q5), from the manifest dbt parsed above and the project's conventions.yml,
# which only this stage copies. The runner's quality job reads the file from
# /project/catalog and adds what it measures after each run.
FROM project AS quality_catalog
COPY --chmod=u=rwX,go=rX --parents stack.yml conventions.ym[l] /project/
RUN mkdir -p /tmp/quality_catalog && \
  python -m metrics_book.quality /project --output /tmp/quality_catalog --sha "$GIT_SHA"

FROM project AS packaged
COPY --from=sync_catalog --chown=0:0 --chmod=u=rwX,go=rX /tmp/sync_catalog/ /project/catalog/
COPY --from=quality_catalog --chown=0:0 --chmod=0644 /tmp/quality_catalog/quality.json /project/catalog/quality.json
# Root's, like the manifest's other readers: only a project with a restricted domain
# has it (compiled_models above).
COPY --from=compiled_models --chown=0:0 --chmod=u=rwX,go=rX /tmp/compiled_models/ /project/catalog/
# Question ids from this commit's Answers-question trailers, read by mb build;
# the runner closes their docs gaps once the commit is published. Ids only,
# never a value; root's, so the container's user cannot change them.
ARG ANSWERS_QUESTIONS
COPY --chmod=u=rwX,go=rX <<EOF /project/answers_questions
${ANSWERS_QUESTIONS}
EOF

# Project files and dbt dependencies must not reintroduce set-ID bits.
RUN find /project /tmp -perm /6000 -exec chmod a-s {} +

# Reassert the core's interpreter protection after every project build step.
USER 0:0
RUN chmod 0711 "$(readlink -f /app/.venv/bin/python3)"
RUN chmod 0711 "$(readlink -f /usr/bin/setpriv)"
USER 1000:1000

# The image is one of two stages, chosen by INFISICAL: the project's, or the
# project's with the CLI. Choosing a whole stage leaves a project on sops or env
# with no layer for the CLI at all; copying from an empty stage instead let
# BuildKit's cache give such a project the layer of one on infisical.
FROM packaged AS project_with_infisical
COPY --from=infisical_extracted --chmod=0755 /tmp/out/infisical /usr/local/bin/infisical
FROM packaged AS project_without_infisical
# The stage is picked by a build argument, so no tag can be read here.
# hadolint ignore=DL3006
FROM project_${INFISICAL}_infisical
