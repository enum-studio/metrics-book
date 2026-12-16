# syntax=docker/dockerfile:1.20.0@sha256:26147acbda4f14c5add9946e2fd2ed543fc402884fd75146bd342a7f6271dc1d
# check=skip=InvalidDefaultArgInFrom
#
# A project's anfra image: the pinned upstream anfra with the project's
# semantic layer in /repo, started through the secrets entrypoint every
# container with secrets uses. `mb build` reads the base from
# x-base-images.anfra in the project's compose.yml, so the digest is written in
# one place, and builds with the project as the build context:
#
#   docker build -f anfra.Dockerfile --build-arg BASE_IMAGE=<that image> \
#     --build-arg JOBS_IMAGE=<the core's jobs image> \
#     --build-arg SECRETS_PROVIDER=<secrets.provider of stack.yml> -t <name>-anfra:<commit> <project>
#
# The entrypoint and the sops it runs come from the core's jobs image, so anfra
# starts the way the other containers do. BASE_IMAGE and JOBS_IMAGE have no
# default on purpose, so a build without them stops at FROM; the check that
# flags an empty default is off for that.
# --target compose keeps the shared manifest link. --target railway copies a
# password-free, root-owned reader file; PGPASSWORD arrives through runtime
# variables. Railway has no read-only root, so /repo and its semantic files
# stay root-owned and read-only in the image. A maintainer must verify Railway's
# volume ownership, RAILWAY_RUN_UID, VOLUME and USER handling, and private names.
ARG JOBS_IMAGE
ARG BASE_IMAGE
FROM ${JOBS_IMAGE} AS jobs

FROM jobs AS semantic_source
COPY --chown=1000:1000 --chmod=u=rwX,go=rX semantic/ /tmp/semantic/
RUN python -m metrics_book.semantic_source prepare /tmp/semantic

FROM jobs AS data_source
# The base jobs image points PROJECT_ROOT at /project; provide only the
# project's non-secret config so the warehouse dispatch uses its real type.
COPY stack.yml /project/stack.yml
# mbr drops a root invocation to worker uid 1001, so jobs uid 1000 writes under
# /tmp instead of trying to create a root-owned /out directory.
RUN WAREHOUSE_READER_DATABASE_URL=postgres://warehouse_reader@postgres.railway.internal:5432/warehouse \
    mbr write-data-source --out /tmp/out \
    && find /tmp/out -type f -exec chmod 0444 {} +

# Extract the pinned helpers on an empty project with no network or project
# credentials. Copy only the executables into the serving image.
# anfra-node also unpacks the Rust engine's library, into its temp folder. The
# second validate runs from that folder made read-only, as the image holds it,
# so a library that does not load stops the build.
FROM ${BASE_IMAGE} AS sidecars
USER 1000:1000
WORKDIR /tmp/anfra-bootstrap
RUN --network=none export ANFRA_HOME=/tmp/anfra-unpack ANFRA_NO_UPDATE_NOTIFIER=1 ANFRA_QUERY_CACHE_ENABLED=0 \
    ANFRA_NODE_ENV_ANFRA_AML_ENGINE=rust ANFRA_NODE_ENV_TMPDIR=/tmp/anfra-rust \
  && mkdir -m 0700 /tmp/anfra-rust \
  && anfra validate \
  && chmod -R u=rX,go= /tmp/anfra-rust \
  && anfra validate \
  && anfra ingest \
  && test -x /tmp/anfra-unpack/sidecars/anfra-node-* \
  && test -x /tmp/anfra-unpack/sidecars/anfra-canal-* \
  && test -s /tmp/anfra-rust/.bun-*.node

FROM ${BASE_IMAGE} AS project
# The user compose runs this image as, stated here too so a layer cannot make it
# root and a scan sees a non-root image.
USER 1000:1000
# This holds the name of a provider, never a value.
# hadolint ignore=DL3064
ARG SECRETS_PROVIDER

# This build input contains declared environment names, never their values.
ARG ANFRA_ENV_NAMES
COPY --chmod=u=rwX,go=rX <<EOF /project/secret_names/anfra
${ANFRA_ENV_NAMES}
EOF

# From this project's stack.yml, as in api.Dockerfile.
# This holds the provider's name, never a value.
# hadolint ignore=DL3064
ENV MB_SECRETS_PROVIDER=${SECRETS_PROVIDER}
COPY --from=jobs /usr/local/bin/sops /usr/local/bin/with_secrets.sh /usr/local/bin/anfra_render.sh /usr/local/bin/
COPY --from=semantic_source --chown=0:0 /tmp/semantic/ /repo/
# The pinned anfra base gives /repo to uid 1000. Keep served definitions and
# their parent read-only because Railway does not make the image root read-only.
# .anfra/config.yml holds the core's anfra settings, AQL compiler v2, as
# CORE_ANFRA_SETTINGS in metrics_book.anfra_check.check; a project cannot set them.
# Debian security fixes checked 2026-12-16; the upstream anfra pin stays owned
# by its upgrade phase. Signed snapshots keep these exact fixes available.
# The anfra base has no CA certificates: this one step borrows the jobs
# image's bundle through a mount, so apt fetches over https and nothing stays
# in the image. Only these signed sources are left for apt to read: no apt.conf
# or apt.conf.d file, and APT_CONFIG points nowhere.
USER 0
RUN --mount=type=bind,from=jobs,source=/etc/ssl/certs/ca-certificates.crt,target=/tmp/ca-certificates.crt \
  rm -f /etc/apt/sources.list /etc/apt/sources.list.d/* /etc/apt/apt.conf.d/* /etc/apt/apt.conf \
  && printf 'Types: deb\nURIs: https://snapshot.debian.org/archive/debian/20261119T000000Z/\nSuites: trixie\nComponents: main\nSigned-By: /usr/share/keyrings/debian-archive-keyring.gpg\n\nTypes: deb\nURIs: https://snapshot.debian.org/archive/debian-security/20261215T210359Z/\nSuites: trixie-security\nComponents: main\nSigned-By: /usr/share/keyrings/debian-archive-keyring.gpg\nCheck-Valid-Until: no\n' > /etc/apt/sources.list.d/debian.sources \
  && APT_CONFIG=/dev/null apt-get -o Acquire::https::Verify-Peer=true -o Acquire::https::Verify-Host=true \
    -o Acquire::https::CaInfo=/tmp/ca-certificates.crt update \
  && APT_CONFIG=/dev/null apt-get -o Acquire::https::Verify-Peer=true -o Acquire::https::Verify-Host=true \
    -o Acquire::https::CaInfo=/tmp/ca-certificates.crt install -y \
    --no-install-recommends apt=3.0.4 libapt-pkg7.0=3.0.4 zlib1g=1:1.3.dfsg+really1.3.1-1+deb13u1 \
    libssl3t64=3.5.10-1~deb13u1 openssl-provider-legacy=3.5.10-1~deb13u1 \
    libc6=2.41-12+deb13u6 libc-bin=2.41-12+deb13u6 libzstd1=1.5.7+dfsg-1+deb13u1 \
    passwd=1:4.17.5-0+deb13u1 login.defs=1:4.17.5-0+deb13u1 \
  && rm -rf /var/lib/apt/lists/* /var/cache/apt/archives/*.deb /var/cache/apt/*.bin \
  && mkdir /repo/.anfra \
  && printf 'aql:\n  compiler:\n    version: v2\n' > /repo/.anfra/config.yml \
  && chown -R 0:0 /repo && chmod -R a-w /repo
USER 1000:1000
# anfra's encrypted secrets (the dockerignore lets no other file in), which
# with_secrets.sh decrypts at start under the sops provider. A reader credential
# reaches the renderer through the environment and stays on anfra's private tmpfs.
# anfra's user owns the encrypted file, so mode 0600 is still readable to it.
COPY --chown=1000:1000 secrets /project/secrets
ENTRYPOINT ["with_secrets.sh", "anfra", "--", "anfra_render.sh", "/usr/bin/tini", "--", "anfra"]
ENV ANFRA_HIDE_ERROR_CAUSES=0 ANFRA_QUERY_CACHE_ENABLED=0
# anfra compiles with its Rust engine, whose library it loads from here and not
# from /tmp, which runs no files. anfra-node refuses a library its own user does
# not own (docs/decisions/anfra.md, "The Rust engine is on").
COPY --from=sidecars --chown=1000:1000 --chmod=u=rX,go= /tmp/anfra-rust/ /opt/anfra-rust/
RUN chmod 0500 /opt/anfra-rust
ENV ANFRA_NODE_ENV_ANFRA_AML_ENGINE=rust ANFRA_NODE_ENV_TMPDIR=/opt/anfra-rust
CMD ["serve", "--no-apps", "--no-mcp", "--addr", "0.0.0.0:7878"]

# /repo/.anfra is root-owned and 0555 from the project stage, so UID 1000 can
# traverse to the read-only files it holds.
FROM project AS railway
COPY --from=data_source --chown=0:0 /tmp/out/ /repo/.anfra/

# Keep compose last so a build without --target still uses the shared manifest.
# Docker gives a new volume the owner and mode of the image's folder it covers,
# so anfra's user owns its scratch volume.
FROM project AS compose
COPY --from=sidecars --chown=0:0 --chmod=0555 \
  /tmp/anfra-unpack/sidecars/anfra-node-* \
  /tmp/anfra-unpack/sidecars/anfra-canal-* \
  /home/anfra/.anfra/sidecars/
USER 0
RUN ln -s /data/anfra_config/data_sources.yml /repo/.anfra/data_sources.yml \
  && install -d -o 1000 -g 1000 -m 0700 /data/anfra_scratch
USER 1000:1000
