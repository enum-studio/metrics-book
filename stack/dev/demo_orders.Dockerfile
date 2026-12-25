# syntax=docker/dockerfile:1.20.0@sha256:26147acbda4f14c5add9946e2fd2ed543fc402884fd75146bd342a7f6271dc1d
#
# The Orders app of the public demo: examples/app-starter as src/demo.ts starts it.
# Anybody may draft and send orders, and the supplier is the pretend one, in the same
# process. The build context is the repository root:
#
#   docker build -f stack/dev/demo_orders.Dockerfile -t metrics-book-demo-orders .
#
# It takes METRICS_BOOK_URL, APP_ORIGIN and METRICS_BOOK_SIGNING_KEY (or
# METRICS_BOOK_SIGNING_KEY_FILE, a file that holds it), without which
# no order is sent, and refuses to start with a SUPPLIER_URL. It writes no file, so run it with a read-only file system and
# at most 256 MiB of memory (docs/operations/public-demo.md).

# Node 24.24.0 security release, 2026-12-07; digest checked 2026-12-23.
FROM node:24.24.0-trixie-slim@sha256:fc3d17e5f2086c620cceb5410af6a7b1e44e6e3079865fbd991101784c896fe6 AS build
ENV PNPM_HOME=/pnpm
ENV PATH=$PNPM_HOME:$PATH
# Corepack installs the pnpm that the root package.json pins.
RUN corepack enable
WORKDIR /repo
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc ./
COPY packages/app/package.json packages/app/
COPY examples/app-starter/package.json examples/app-starter/
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
  pnpm install --frozen-lockfile --filter app-starter...
COPY packages/app/ packages/app/
COPY examples/app-starter/src/ examples/app-starter/src/
# The page, and the server as one file. pretend-supplier.ts starts by itself only
# as the file Node was given, which in one file every part would be.
WORKDIR /repo/examples/app-starter
RUN pnpm build \
  && pnpm exec esbuild src/demo.ts --bundle --platform=node --format=esm --target=node24 \
    --define:import.meta.main=false --outfile=dist/demo.js

FROM node:24.24.0-trixie-slim@sha256:fc3d17e5f2086c620cceb5410af6a7b1e44e6e3079865fbd991101784c896fe6
ENV NODE_ENV=production \
  HOST=0.0.0.0 \
  PORT=5174
RUN chmod o-w /var/tmp /run/lock \
  && rm -rf /usr/local/lib/node_modules /opt/yarn-* \
  && rm -f /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
    /usr/local/bin/yarn /usr/local/bin/yarnpkg
# The server reads its page beside itself and the script from ../dist. Every file
# stays root's.
WORKDIR /app
COPY --from=build /repo/examples/app-starter/dist/demo.js src/
COPY --from=build /repo/examples/app-starter/src/index.html /repo/examples/app-starter/src/style.css src/
COPY --from=build /repo/examples/app-starter/dist/page.js dist/
COPY --from=build /repo/examples/app-starter/package.json ./
# Numeric, so a runtime can check it is not root.
USER 10001:10001
EXPOSE 5174
HEALTHCHECK --interval=10s --timeout=3s --start-period=5s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + process.env.PORT + '/.well-known/metrics-book.json').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
# Anybody may write to it: a small heap keeps a flood of posts inside 256 MiB.
# A key given as a file stays out of docker inspect. A file that does not give
# one stops the app: without a key it would run and send no order.
CMD ["sh", "-c", "if [ -n \"$METRICS_BOOK_SIGNING_KEY_FILE\" ]; then METRICS_BOOK_SIGNING_KEY=\"$(cat \"$METRICS_BOOK_SIGNING_KEY_FILE\")\" && [ -n \"$METRICS_BOOK_SIGNING_KEY\" ] || exit 1; export METRICS_BOOK_SIGNING_KEY; fi; exec node --max-old-space-size=96 --max-semi-space-size=8 src/demo.js"]
