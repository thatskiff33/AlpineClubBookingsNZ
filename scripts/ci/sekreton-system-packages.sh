#!/usr/bin/env bash
# Installs the system packages Sekreton's sandbox checks need: PostgreSQL's
# server tools (scripts/ci/disposable-postgres.sh), gh, jq (the related-tests
# job reaches `pr-body-file.test.mjs`, which runs ci.yml's jq step), and
# Docker's client with its Compose plugin (the same job reaches
# `env-delivery-census.test.ts` through every change to `strip-comments.ts`,
# and that suite runs `docker compose config`: a render in the client, so no
# Docker daemon is installed or started).
#
# `[setup]` in .sekreton/config.toml runs this, in place of an
# `[environment] packages` list, because that list is one plain
# `apt-get install` and a failure there stops setup before `pnpm install`.
# It fails on a sandbox image whose installed packages are already
# inconsistent (seen: dbus-x11 one security patch behind the D-Bus libraries it
# pins): apt then installs only the names it is given and none of their
# dependencies, so `postgresql` cannot install. Naming every dependency instead
# pins one distribution's PostgreSQL major, which a different image does not
# carry. Repairing the image first lets the same two unversioned names install
# on any Debian or Ubuntu image.
set -euo pipefail

# The sandbox runs as root, or as a user with passwordless sudo.
as_root=()
if [ "$(id -u)" -ne 0 ]; then
  as_root=(sudo -n)
fi
# Retry a transient mirror failure rather than fail all of setup on it.
apt_get=("${as_root[@]}" env DEBIAN_FRONTEND=noninteractive apt-get -o Acquire::Retries=3)

"${apt_get[@]}" update
# A no-op on a consistent image.
"${apt_get[@]}" install -y --fix-broken
"${apt_get[@]}" install -y --no-install-recommends postgresql gh jq
# On its own, and not fatal: these two names are Debian 13's (Ubuntu ships the
# client in docker.io and the plugin as docker-compose-v2, and Debian 12's
# docker-compose is version 1, with no `docker compose`), and a miss must not
# stop setup before `pnpm install` for the sake of one suite. That suite fails,
# never skips, without the plugin, so a miss still shows as a red check.
if ! { "${apt_get[@]}" install -y --no-install-recommends docker-cli docker-compose &&
  docker compose version >/dev/null; }; then
  echo "sekreton-system-packages: \`docker compose\` is not available, so env-delivery-census.test.ts will fail wherever the related-tests job reaches it. Install this image's Docker client and Compose plugin packages here." >&2
fi
