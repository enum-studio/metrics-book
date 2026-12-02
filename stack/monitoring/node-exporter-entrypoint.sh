#!/bin/sh
set -eu
# Observe the host mount namespace, including overlay roots, through a read-only bind.
exec /bin/node_exporter --path.rootfs=/host --collector.filesystem.mount-points-include='^(/|/data)$' --collector.filesystem.fs-types-exclude='^tmpfs$' "$@"
