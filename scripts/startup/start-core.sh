#!/usr/bin/env bash
# Step 3 — build and start the core service, and apply its database
# migrations.
#
# Migrations are not a separate command here: that stack's compose file
# already has a one-shot `migrate` service that every other service waits
# on (`condition: service_completed_successfully`), so bringing the stack
# up runs them and nothing serves traffic until they have finished
# cleanly. Waiting for the API to answer /health is therefore also proof
# that the migrations succeeded.
#
# The stack's compose file maps host port 9100 on loopback only. When the
# platform .env sets CORE_PUBLISH_ADDRESS (Login and Remote Access REQ-05),
# which derive-env.sh copies into services/core/.env, the same port is also
# published on that address, through a second compose file written here for
# this one command. validate-env.sh has already refused an address Docker
# could not bind beside loopback.

set -euo pipefail
STARTUP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib.sh
source "$STARTUP_DIR/lib.sh"

begin_step start-core
require_command docker

[[ -f "$VERTAIR_ROOT/services/core/.env" ]] \
  || die "services/core/.env is missing — scripts/startup/derive-env.sh has not run"

CORE_COMPOSE_FILES=(-f docker-compose.yml)
publish_address="$(env_file_get "$VERTAIR_ROOT/services/core/.env" CORE_PUBLISH_ADDRESS || true)"
# Leading and trailing whitespace, a carriage return included, is removed, as
# validate-env.sh removes it before checking the address; Docker would refuse
# the padded value.
publish_address="${publish_address#"${publish_address%%[![:space:]]*}"}"
publish_address="${publish_address%"${publish_address##*[![:space:]]}"}"
if [[ -n "$publish_address" ]]; then
  PUBLISH_OVERRIDE="$(mktemp "${TMPDIR:-/tmp}/core-publish-address.XXXXXX")"
  trap 'rm -f "$PUBLISH_OVERRIDE"' EXIT
  # The published container port, core/settings.py's PUBLISHED_CONTAINER_PORT,
  # as the loopback mapping in docker-compose.yml names it. The long syntax
  # takes an IPv6 address without brackets.
  cat > "$PUBLISH_OVERRIDE" <<OVERRIDE
services:
  api:
    ports:
      - target: 9101
        published: "9100"
        host_ip: "$publish_address"
        protocol: tcp
OVERRIDE
  CORE_COMPOSE_FILES+=(-f "$PUBLISH_OVERRIDE")
  log "publishing the core service's port 9100 on $publish_address as well as on 127.0.0.1"
fi

# Core's image is built once, through `migrate`: the six services that run
# it all name `image: vertair-core` in docker-compose.yml, so one build gives
# every one of them the new image. `up --build` would build it once per
# service instead, six builds of the same content at the same time.
compose_in services/core "${CORE_COMPOSE_FILES[@]}" build migrate \
  || die "the core service stack did not start"

# Every service in services/core/docker-compose.yml except pm-agents, which
# step 9 starts after the project registry is reloaded (Agent Runtime
# REQ-16): its entrypoint reads the project list once, at start. No
# `--build`: the image was built above, and `up` still replaces a container
# whose image changed.
compose_in services/core "${CORE_COMPOSE_FILES[@]}" up -d \
  core-postgres migrate api relay consumers librarian library-reconcile \
  || die "the core service stack did not start"

for _ in $(seq 1 60); do
  if docker exec core-api curl -fsS http://localhost:9100/health >/dev/null 2>&1; then
    log "the core service is answering /health (migrations applied)"
    status service core-api healthy
    end_step start-core
    exit 0
  fi
  sleep 2
done

status service core-api unhealthy
die "the core service did not answer /health within 120s"
