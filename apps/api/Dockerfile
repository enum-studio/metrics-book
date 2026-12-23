# syntax=docker/dockerfile:1.20.0@sha256:26147acbda4f14c5add9946e2fd2ed543fc402884fd75146bd342a7f6271dc1d
#
# The api image, metrics-book-api. The build context is the repository root:
#
#   docker build -f apps/api/Dockerfile --build-arg GIT_SHA=$(git rev-parse HEAD) \
#     -t metrics-book-api .
#
# Dockerfile.dockerignore beside this file keeps the context to the workspace
# manifests, this package, the chart option it draws with (packages/charts) and
# the SPA and docs it serves (apps/web, apps/docs, packages/tokens, the typed
# client packages/client and the design kit's kit.css the SPA imports), plus
# the site's src/links.ts that the docs read and the runner's warehouse
# resource descriptor. Without GIT_SHA the image
# builds, and the server refuses to start, naming it.

# Only its CA bundle is used, mounted into one apt step; same digest as the jobs base.
FROM python:3.13-slim@sha256:e48f59cdba69a3cbd9ed2cf0f348d90d45a8d350d98134cf1070bc106ee9ed90 AS ca_bundle

# Node 24.24.0 security release, 2026-12-07; digest checked 2026-12-23.
FROM node:24.24.0-trixie-slim@sha256:fc3d17e5f2086c620cceb5410af6a7b1e44e6e3079865fbd991101784c896fe6 AS pnpm
ENV PNPM_HOME=/pnpm
ENV PATH=$PNPM_HOME:$PATH
# Corepack installs the pnpm that the root package.json pins.
RUN corepack enable
WORKDIR /repo
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc ./
COPY apps/api/package.json apps/api/
COPY packages/charts/package.json packages/charts/
# The api's tests import the client as a workspace devDependency.
COPY packages/client/package.json packages/client/

# The SPA: pnpm build checks the source for VITE_ variables, then vite writes
# dist/, which src/main.ts loads at start from SPA_DIR.
FROM pnpm AS web
COPY apps/web/package.json apps/web/
COPY packages/tokens/package.json packages/tokens/
COPY packages/kit/package.json packages/kit/
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
  pnpm install --frozen-lockfile --filter @metrics-book/web...
COPY packages/tokens/ packages/tokens/
COPY packages/charts/ packages/charts/
# The typed client of /api/v1, which the SPA imports as source.
COPY packages/client/ packages/client/
# styles.css imports the design kit's stylesheet by path.
COPY packages/kit/kit.css packages/kit/
COPY apps/web/ apps/web/
# The settings screens import the runner's warehouse resource descriptor as a
# value, for each warehouse's budgets and defaults.
COPY stack/runner/src/metrics_book_runner/warehouses/resource_metadata.json stack/runner/src/metrics_book_runner/warehouses/
# The sections, link kinds and link templates the web app shares with the api:
# one file with no imports, so the SPA builds links with the api's own code.
COPY apps/api/src/services/ui-core.ts apps/api/src/services/
COPY templates/ecommerce/transform/models/ templates/ecommerce/transform/models/
COPY templates/ecommerce/transform/sample_models/ templates/ecommerce/transform/sample_models/
RUN pnpm --filter @metrics-book/web build

FROM pnpm AS docs
ENV ASTRO_TELEMETRY_DISABLED=1
COPY apps/docs/package.json apps/docs/
COPY packages/tokens/package.json packages/tokens/
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
  pnpm install --frozen-lockfile --filter @metrics-book/docs...
COPY packages/tokens/ packages/tokens/
# The docs config reads the site's one switch for linking the repository, and
# the cost page cites the site's own sources, which name the stars' read date.
COPY apps/site/src/links.ts apps/site/src/links.ts
COPY apps/site/src/lib/sources.ts apps/site/src/lib/stars.ts apps/site/src/lib/
COPY apps/site/src/data/stars.json apps/site/src/data/
COPY apps/docs/ apps/docs/
RUN pnpm --filter @metrics-book/docs build

FROM pnpm AS build
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
  pnpm install --frozen-lockfile --filter @metrics-book/api...
COPY packages/charts/ packages/charts/
COPY apps/api/ apps/api/
COPY stack/runner/src/metrics_book_runner/warehouses/resource_metadata.json stack/runner/src/metrics_book_runner/warehouses/
RUN pnpm --filter @metrics-book/charts build
# The runtime manifest names every subpath the repository's manifest exports, as
# compiled JavaScript, and the build stops when one was not compiled: a subpath
# left out here crash-loops the api at its first import.
# hadolint ignore=DL3059
RUN node -e 'const fs=require("node:fs");const d="packages/charts";const m=JSON.parse(fs.readFileSync(d+"/package.json","utf8"));const e={};for(const[k,v]of Object.entries(m.exports)){const js=(typeof v==="string"?v:v.default).replace(/^\.\/src\//,"./dist/").replace(/\.ts$/,".js");if(!fs.existsSync(d+"/"+js.slice(2))){console.error("charts: "+k+" has no "+js);process.exit(1)}e[k]=js}fs.writeFileSync(d+"/dist/package.runtime.json",JSON.stringify({name:m.name,type:"module",exports:e}))'
# Its own layer, so a charts rebuild does not rerun on an api change.
# hadolint ignore=DL3059
RUN pnpm --filter @metrics-book/api build

# Only what the server imports at runtime: no TypeScript, vitest or drizzle-kit.
FROM pnpm AS runtime_deps
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
  pnpm install --frozen-lockfile --prod --filter @metrics-book/api...
COPY apps/api/scripts/prune-runtime.mjs /prune-runtime.mjs
RUN node /prune-runtime.mjs /repo/apps/api /repo/node_modules/.pnpm

# Digest checked 2026-12-23, matching the build interpreter and Debian release.
FROM node:24.24.0-trixie-slim@sha256:fc3d17e5f2086c620cceb5410af6a7b1e44e6e3079865fbd991101784c896fe6
# Signed immutable sources provide patched C, compression and TLS libraries.
# The node slim base has no CA certificates: this one step borrows the
# ca_bundle stage's bundle through a mount, so apt fetches over https and
# nothing stays in the image.
RUN --mount=type=bind,from=ca_bundle,source=/etc/ssl/certs/ca-certificates.crt,target=/tmp/ca-certificates.crt \
  rm -f /etc/apt/sources.list /etc/apt/sources.list.d/* \
  && printf 'Types: deb\nURIs: https://snapshot.debian.org/archive/debian/20261119T000000Z/\nSuites: trixie\nComponents: main\nSigned-By: /usr/share/keyrings/debian-archive-keyring.gpg\n\nTypes: deb\nURIs: https://snapshot.debian.org/archive/debian-security/20261215T210359Z/\nSuites: trixie-security\nComponents: main\nSigned-By: /usr/share/keyrings/debian-archive-keyring.gpg\nCheck-Valid-Until: no\n' > /etc/apt/sources.list.d/debian.sources \
  && apt-get -o Acquire::https::CaInfo=/tmp/ca-certificates.crt update \
  && apt-get -o Acquire::https::CaInfo=/tmp/ca-certificates.crt install -y \
    --no-install-recommends \
    libssl3t64=3.5.10-1~deb13u1 \
    openssl-provider-legacy=3.5.10-1~deb13u1 \
    libzstd1=1.5.7+dfsg-1+deb13u1 \
    libc6=2.41-12+deb13u6 \
    libc-bin=2.41-12+deb13u6 \
    zlib1g=1:1.3.dfsg+really1.3.1-1+deb13u1 \
    passwd=1:4.17.5-0+deb13u1 \
    login.defs=1:4.17.5-0+deb13u1 \
  && rm -rf /var/lib/apt/lists/*

ARG GIT_SHA
ENV NODE_ENV=production \
  GIT_SHA=$GIT_SHA \
  PORT=3000 \
  LOG_LEVEL=info \
  SPA_DIR=/app/apps/web/dist \
  DOCS_DIR=/app/docs
# A user of its own with no home, rather than the image's node user, whose
# home is writable; with /var/tmp and /run/lock closed too, /tmp is the one
# place it can write. Numeric, so a runtime can check it is not root.
RUN useradd --system --uid 10001 --user-group --no-create-home --home-dir /nonexistent \
    --shell /usr/sbin/nologin api \
  && chmod o-w /var/tmp /run/lock \
  && rm -rf /usr/local/lib/node_modules /opt/yarn-* \
  && rm -f /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
    /usr/local/bin/yarn /usr/local/bin/yarnpkg /usr/local/bin/pnpm /usr/local/bin/pnpx
# The workspace layout is kept: apps/api/node_modules links into the root
# node_modules/.pnpm. Every file stays root's.
WORKDIR /app
COPY --from=runtime_deps /repo/node_modules node_modules
COPY --from=runtime_deps /repo/apps/api/node_modules apps/api/node_modules
COPY --from=build /repo/apps/api/dist apps/api/dist
# GET /api/v1/openapi.json serves this file, read from beside dist/.
COPY --from=build /repo/apps/api/openapi.json apps/api/openapi.json
# Keep the same relative path from dist as from the source in the checkout.
COPY --from=build /repo/stack/runner/src/metrics_book_runner/warehouses/resource_metadata.json stack/runner/src/metrics_book_runner/warehouses/
COPY --from=web /repo/apps/web/dist apps/web/dist
COPY --from=docs /repo/apps/docs/dist docs
# The chart option, compiled: in the repository the package's manifest names its
# TypeScript for the tools that read that, and here the build is all there is.
# Both launchers run plain `node dist/main.js`, so no flag has to pick it.
COPY --from=build /repo/packages/charts/dist packages/charts/dist
COPY --from=build /repo/packages/charts/dist/package.runtime.json packages/charts/package.json

COPY apps/api/package.json apps/api/
# Next to dist, as in the checkout: src/db/migrate.ts finds them at ../../drizzle.
COPY apps/api/drizzle apps/api/drizzle
WORKDIR /app/apps/api
USER 10001:10001
RUN node --input-type=module -e "import { parse } from 'libpg-query'; if (!(await parse('select 1')).stmts[0]?.stmt?.SelectStmt) process.exit(1)"
EXPOSE 3000
HEALTHCHECK --interval=10s --timeout=3s --start-period=30s --retries=3 \
  CMD ["node", "-e", "fetch(`http://127.0.0.1:${process.env.PORT}/health`).then((response) => process.exit(response.ok ? 0 : 1), () => process.exit(1))"]
# Migrate as the migrator (MIGRATOR_DATABASE_URL), then serve as api_rw
# (DATABASE_URL). exec hands the shell's process to the server, so it receives
# the container's SIGTERM; a failed migration exits before the server starts.
# env -u takes the migrator's URL out of the server's environment: the migrator
# owns every table, audit_event included, and only the migration needs it.
CMD ["sh", "-c", "node dist/db/migrate.js && exec env -u MIGRATOR_DATABASE_URL node dist/main.js"]
