# syntax=docker/dockerfile:1.20.0@sha256:26147acbda4f14c5add9946e2fd2ed543fc402884fd75146bd342a7f6271dc1d
#
# metricsbook.io, the landing page and the docs, as static files behind nginx.
# The build context is the repository root:
#
#   docker build -f apps/site/Dockerfile -t metricsbook-site .
#   docker run --rm -p 8080:8080 metricsbook-site
#
# Dokploy builds it on every push to the branch it tracks. Dockerfile.dockerignore
# beside this file keeps the context to the workspace manifests and the three
# packages the build reads: the site, the docs and the tokens.

FROM node:24-slim@sha256:dc26ae92c9fb15cf6b1d63e20f0944b2efe0f115b20e00be48fb23fceb061c54 AS build
ENV PNPM_HOME=/pnpm
ENV PATH=$PNPM_HOME:$PATH
# Corepack installs the pnpm that the root package.json pins.
RUN corepack enable
WORKDIR /repo
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc ./
COPY apps/site/package.json apps/site/
COPY apps/docs/package.json apps/docs/
COPY packages/tokens/package.json packages/tokens/
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
  pnpm install --frozen-lockfile --filter "@metrics-book/site..." --filter "@metrics-book/docs..."
COPY packages/tokens/ packages/tokens/
COPY apps/docs/ apps/docs/
COPY apps/site/ apps/site/
# Today's site in dist/, and in editions/ what changes on each day to come on
# which a page goes live. A cached layer from an earlier day stays right: its
# editions reach every scheduled day, and nginx picks one by the clock.
RUN pnpm --filter @metrics-book/site build

# The image's own user (101) and port (8080): it never runs as root.
FROM nginxinc/nginx-unprivileged:1.30.6-alpine@sha256:f5116ed4606f3eb015dd4a8e28cb9b351476dc0ad4bc6e9f93b19cec130cdf03
USER 101
COPY apps/site/nginx.conf /etc/nginx/conf.d/default.conf
COPY apps/site/nginx-headers.inc /etc/nginx/conf.d/headers.inc
COPY --from=build /repo/apps/site/dist /usr/share/nginx/html
# Outside the served folder. editions.conf names these paths. The files keep the
# times the build gave them, which nginx makes ETag and Last-Modified from.
COPY --from=build /repo/apps/site/editions /usr/share/nginx/editions
COPY --from=build /repo/apps/site/editions/editions.conf /etc/nginx/conf.d/editions.conf
# The editions switch by nginx's clock, which must read UTC.
ENV TZ=UTC
EXPOSE 8080
HEALTHCHECK --interval=10s --timeout=3s --start-period=5s --retries=3 \
  CMD ["wget", "-q", "--spider", "http://127.0.0.1:8080/"]
