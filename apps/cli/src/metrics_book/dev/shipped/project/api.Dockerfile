# syntax=docker/dockerfile:1.20.0@sha256:26147acbda4f14c5add9946e2fd2ed543fc402884fd75146bd342a7f6271dc1d
# check=skip=InvalidDefaultArgInFrom
#
# A project's api image: the core's api image with the project's files in
# /project, started through the secrets entrypoint every container with secrets
# uses. `mb build` builds it with the project as the build context:
#
#   docker build -f api.Dockerfile --build-arg BASE_IMAGE=<the core's api image> \
#     --build-arg JOBS_IMAGE=<the project's jobs image, built first> \
#     --build-context brand=<the folder mb build staged from the brand> \
#     --build-context blocks=<the project's blocks folder or an empty folder> \
#     --build-context dataset_catalog=<the generated catalogs folder mb build staged:
#       datasets.json, pages.json, reports.json and secrets.json> \
#     --build-arg GIT_SHA=<the project's commit> \
#     --build-arg INFISICAL=<with, when stack.yml names the infisical provider> \
#     -t <name>-api:<commit> <project>
#
# The entrypoint and the sops it runs come from the core's jobs image, as in
# anfra.Dockerfile. api.Dockerfile.dockerignore beside this file lets the
# context hold only what is copied below. BASE_IMAGE and JOBS_IMAGE have no
# default on purpose, so a build without them stops at FROM; the check that
# flags an empty default is off for that.
ARG BASE_IMAGE
ARG JOBS_IMAGE
ARG INFISICAL=without
FROM ${JOBS_IMAGE} AS jobs

FROM jobs AS sync_catalog
ARG GIT_SHA
ARG SYNC_ENABLED=0
ARG SYNC_DEFINITION_DIGEST
# The built jobs tree and its fresh dbt parse are the catalog's only inputs.
RUN mkdir /tmp/sync_catalog && \
  if [ "$SYNC_ENABLED" = 1 ]; then \
    python -m metrics_book.sync_catalog /project "$GIT_SHA" \
      --output /tmp/sync_catalog --expect-digest "$SYNC_DEFINITION_DIGEST"; \
  fi

# Every node's restricted domains, from the same dbt parse and the project's
# access/domains.yml. The build stops when a dataset exposes a model built on
# another domain's restricted one (domains.restricted_exposed). It refuses outdated
# policies and the retired sensitivity tag as mb check does. For a project with a
# restricted domain it reads the models the jobs image compiled offline, so a
# relation dbt records no edge for travels or is refused
# (domains.unresolved_relation). Docker may have kept that compile from an earlier
# build, so this stage first proves it was made from exactly this commit's
# transform/ files and warehouse (domains.compiled_outdated), and it never falls
# back to a manifest without compiled SQL. It decides on this commit's files, and
# runs again whenever the jobs image changed.
FROM jobs AS model_domains
RUN mkdir /tmp/model_domains && \
  python -m metrics_book.model_domains_catalog /project --output /tmp/model_domains \
    --compiled /project/catalog/compiled_manifest.json

# The Infisical CLI, pinned by version and SHA-256 per architecture. BuildKit
# builds a stage only when the image needs it, so a project on sops or env
# fetches nothing and its image has no infisical binary.
FROM scratch AS infisical_archive_amd64
ADD --checksum=sha256:4005a430258df60401ae5288ab0412371f2e56f224ed461758dd2ec83887d556 --chmod=0644 \
  https://github.com/Infisical/cli/releases/download/v0.44.9/cli_0.44.9_linux_amd64.tar.gz /cli.tar.gz
FROM scratch AS infisical_archive_arm64
ADD --checksum=sha256:51d48b2cff6a14dce44090db8a7b16804e9ecea4b6252716009c44495021ca52 --chmod=0644 \
  https://github.com/Infisical/cli/releases/download/v0.44.9/cli_0.44.9_linux_arm64.tar.gz /cli.tar.gz
# The stage is named by the target architecture, so no tag can be read here.
# hadolint ignore=DL3006
FROM infisical_archive_${TARGETARCH} AS infisical_archive

FROM jobs AS infisical_extracted
# /tmp is writable to the base image's user, so this stage needs no root.
RUN --mount=from=infisical_archive,target=/archive \
  mkdir /tmp/out && tar -xzf /archive/cli.tar.gz -C /tmp/out infisical

# The API user cannot remove a root-owned empty file after COPY.
FROM ${BASE_IMAGE} AS anonymous_access
ARG ANONYMOUS_ACCESS
RUN mkdir /tmp/anonymous_access && \
  if [ -n "$ANONYMOUS_ACCESS" ]; then \
    printf '%s' "$ANONYMOUS_ACCESS" > /tmp/anonymous_access/anonymous.yml; \
  fi

FROM ${BASE_IMAGE} AS project
# The user compose runs this image as, stated here too so a layer cannot make it
# root and a scan sees a non-root image.
USER 10001:10001
COPY --from=sync_catalog --chown=0:0 --chmod=u=rwX,go=rX /tmp/sync_catalog/ /project/catalog/
# Root's, mode 0644: the api reads it once at start and refuses to start without it.
COPY --from=model_domains --chown=0:0 --chmod=0644 /tmp/model_domains/model_domains.json /project/catalog/model_domains.json
# What the project's policies read beyond the question (project/policy_reads.py,
# written by the same stage). The api keeps a Cerbos answer for a few seconds only
# while this file says every policy reads nothing else. Root's, mode 0644.
COPY --from=model_domains --chown=0:0 --chmod=0644 /tmp/model_domains/policy_reads.json /project/catalog/policy_reads.json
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
ARG SEARCH_PROVIDER
ARG SEARCH_MODEL
ENV MB_SEARCH_PROVIDER=${SEARCH_PROVIDER} \
  MB_SEARCH_MODEL=${SEARCH_MODEL}
# Public and never fetched: the doctor shows it (monitoring.external_check_url).
ARG EXTERNAL_CHECK_URL
ENV MB_EXTERNAL_CHECK_URL=${EXTERNAL_CHECK_URL}
# This holds the names of secrets, never a value.
# hadolint ignore=DL3064
ARG SECRET_NAMES
# The names the secrets manifest gives this container (mb build writes them from
# the core's and the project's active manifests). Sops refuses other stored
# names; Infisical exports only these names. Root's, so the container's
# user cannot change them. rX, not 0644: the parent folders it makes get the
# mode too, and one without the search bit would shut /project.
COPY --chmod=u=rwX,go=rX <<EOF /project/secret_names/api
${SECRET_NAMES}
EOF

# The generated catalogs (datasets, pages, reports, secrets) can exceed a process
# argument's size limit, so they are files of one named context.
# hadolint ignore=DL3022
COPY --from=dataset_catalog --chown=0:0 --chmod=u=rwX,go=rX /datasets.json /project/catalog/datasets.json

# Root ownership keeps the checked configuration immutable to the API user.
COPY --from=anonymous_access --chown=0:0 --chmod=u=rwX,go=rX /tmp/anonymous_access/ /project/access/
# hadolint ignore=DL3022
COPY --from=dataset_catalog --chown=0:0 --chmod=u=rwX,go=rX /pages.json /project/catalog/pages.json

# blocks is the checked project folder, or an empty named context.
# hadolint ignore=DL3022
COPY --from=blocks --chown=0:0 --chmod=u=rwX,go=rX / /project/blocks/

# Report audiences are access inputs, so this build-time snapshot stays
# root-owned and unwritable by the api user.
# hadolint ignore=DL3022
COPY --from=dataset_catalog --chown=0:0 --chmod=u=rwX,go=rX /reports.json /project/catalog/reports.json

# Every secret's name and what uses it, never a value: the api reports on its own
# secrets from it (apps/api/src/secrets/report.ts). Root's, so the api's user
# cannot let another name show a hint.
# hadolint ignore=DL3022
COPY --from=dataset_catalog --chown=0:0 --chmod=u=rwX,go=rX /secrets.json /project/catalog/secrets.json

COPY --from=jobs /usr/local/bin/sops /usr/local/bin/with_secrets.sh /usr/local/bin/
# Every file stays root's. The base image's user only reads them, and its
# name is left alone so a layer cannot change who the api runs as.
COPY semantic/apps /project/semantic/apps
COPY terms /project/terms
# The brand mb build checked and staged (brand_image.py), as the named context
# `brand`: brand.json, palette.css, look.css, fonts/, the logo, mark and icons. The api
# reads these names and no others (apps/api/src/brand/paths.ts). Root's, 0644.
# brand is a named build context that mb build passes, not a stage.
# hadolint ignore=DL3022
COPY --from=brand --chmod=u=rwX,go=rX / /project/brand/
# Only the files the api reads (the dockerignore lets no other in): policies
# are Cerbos's image and people use database grants. Each COPY names its full
# destination, so a directory in a file's place cannot add files beside it.
# Root's, the folder 0755 and the files 0644 (rX adds the search bit to the
# folder alone), so the api's user can read them and cannot change them; a
# change to either is a new image. The optional legacy assignments copy remains
# for retained image fixtures and is refused at startup; database projects
# carry only the required service declarations.
COPY --chmod=u=rwX,go=rX access/assignments.ym[l] /project/access/assignments.yml
COPY --chmod=u=rwX,go=rX access/service_accounts.yml /project/access/service_accounts.yml
# access/apps.yml is optional: a project without it declares no app.
COPY --chmod=u=rwX,go=rX access/apps.ym[l] /project/access/apps.yml
COPY stack.yml /project/stack.yml
# The api's encrypted secrets (the dockerignore lets no other file in), which
# with_secrets.sh decrypts at start under the sops provider. The api's user owns
# the file, so a mode 0600 one is still readable to it. A project with no
# secrets for the api yet has an empty folder here.
COPY --chown=10001:10001 secrets /project/secrets
# Last, as they change with each commit: no step above runs again for them.
ARG GIT_SHA
ARG SYNC_ENABLED=0
ARG SYNC_DEFINITION_DIGEST
ENV MB_SYNC_ENABLED=${SYNC_ENABLED} \
  SYNC_DEFINITION_DIGEST=${SYNC_DEFINITION_DIGEST}
# The project's commit, not the core's: it is what a deploy and mb verify compare.
# PROJECT_ROOT is the project: the api reads service_accounts.yml, apps.yml and
# anonymous policy there, once at start.
ENV GIT_SHA=${GIT_SHA} \
  PROJECT_ROOT=/project
# The base image's command (migrate as the migrator, then serve as api_rw) runs
# inside the entrypoint, so MIGRATOR_DATABASE_URL and DATABASE_URL are in its
# environment, and the server loses the first (env -u). Setting an entrypoint
# clears the base's command, so it is written again.
ENTRYPOINT ["with_secrets.sh", "api", "--"]
CMD ["sh", "-c", "node dist/db/migrate.js && exec env -u MIGRATOR_DATABASE_URL node dist/main.js"]

# The image is one of two stages, chosen by INFISICAL: the project's, or the
# project's with the CLI. Choosing a whole stage leaves a project on sops or env
# with no layer for the CLI at all; copying from an empty stage instead let
# BuildKit's cache give such a project the layer of one on infisical.
FROM project AS project_with_infisical
COPY --from=infisical_extracted --chmod=0755 /tmp/out/infisical /usr/local/bin/infisical
FROM project AS project_without_infisical
# The stage is picked by a build argument, so no tag can be read here.
# hadolint ignore=DL3006
FROM project_${INFISICAL}_infisical
