# syntax=docker/dockerfile:1.20.0@sha256:26147acbda4f14c5add9946e2fd2ed543fc402884fd75146bd342a7f6271dc1d
# check=skip=InvalidDefaultArgInFrom
#
# A project's Cerbos image: the pinned upstream Cerbos with the project's
# policies in /config/policies, which the config names. They are part of the
# image's own root, so a new policy image is a new set of policies. Not in
# /policies: the upstream image declares that a volume, and compose would carry
# a volume's old policies over to the new container. `mb build` reads the base from
# x-base-images.cerbos in the project's compose.yml and builds with the
# project as the build context:
#
#   docker build -f cerbos.Dockerfile --build-arg BASE_IMAGE=<that image> \
#     -t <name>-cerbos:<commit> <project>
#
# BASE_IMAGE has no default on purpose, so a build without it stops at FROM;
# the check that flags an empty default is off for that.
# The config is in the image for Railway. Compose's bind mount overrides it.
# The Railway deploy test must still prove volume ownership, RAILWAY_RUN_UID,
# VOLUME handling, image USER handling and private network names.
ARG BASE_IMAGE
FROM ${BASE_IMAGE}
# The upstream image runs as root. This is the user compose runs it as, stated
# here too so a scan sees a non-root image.
USER 10001:10001
COPY access/policies/ /config/policies/
COPY .metrics_book/stack/cerbos/config.yaml /config/config.yaml
CMD ["server", "--config=/config/config.yaml"]
