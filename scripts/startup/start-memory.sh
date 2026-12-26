#!/usr/bin/env bash
# Step 6 — create the shared harness volume, then build and start Memory
# without its indexer, its proposal model or its semantic layer.
#
# `memory-indexer` and `memory-semantics` are deliberately not started here.
# The indexer begins embedding the platform corpus at once with a local model,
# and the semantic layer's catch-up derives the whole corpus with inference at
# start; both are CPU-heavy, and step 9 builds the project container while
# that would still be running; on a small host the build starves.
# `memory-proposer` is held back with them: memory-semantics calls it, and
# loading its model takes gigabytes of memory the project build needs.
# start-project.sh (step 9) starts all three after the project container is
# up, the proposer before the semantic layer. Its image, which is its own
# (services/memory/proposer/), is pulled or built here, before the rest of
# Memory's, so step 9 only starts it. Everything else in Memory starts here,
# and the `up` names those services, so none of the three is ever brought up
# as a dependency or by accident.
#
# Every project container that runs an agent mounts its own subdirectory of
# one shared named volume, `vertair-harness`, at the agent harness's
# `projects/` directory, so the sessions it writes survive a recreate;
# Memory's copier reads every project's sessions from it (Durable Agent
# Session Record REQ-01). This step creates the volume when it is absent and
# uses it when it is already there; scripts/init-project.sh does the same
# before it makes a project's subdirectory of it, so neither has to come
# first. This step runs after create-network, whose `vertair` network
# Memory's stack joins.
#
# `docker volume create` leaves an existing volume, and what it holds, as it
# is, so a volume init-project.sh made first is used, not recreated, and
# re-running is safe. Memory's compose file and every project's name the
# volume `external`, so no `docker compose down -v` deletes it.

set -euo pipefail
STARTUP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib.sh
source "$STARTUP_DIR/lib.sh"

begin_step start-memory
require_command docker

[[ -f "$VERTAIR_ROOT/services/memory/.env" ]] \
  || die "services/memory/.env is missing — scripts/startup/derive-env.sh has not run"

docker volume create "$VERTAIR_HARNESS_VOLUME" >/dev/null \
  || die "could not create the shared harness volume '$VERTAIR_HARNESS_VOLUME'"
log "shared harness volume '$VERTAIR_HARNESS_VOLUME' exists"

# memory-proposer's image: llama.cpp's server and the proposal model, baked
# in at build (Assertions REQ-05). Compiling the one and downloading the other
# takes tens of minutes, so .github/workflows/memory-proposer-image.yml
# publishes the image, tagged with the git tree hash of its build context.
# This pulls the image of exactly the files in this checkout, under the name
# Compose gives a local build, and returns non-zero when it cannot: a changed
# or untracked file there, no such image, no route to the registry, or a
# daemon that is not amd64, the one platform published.
PROPOSER_DIR=services/memory/proposer
PROPOSER_PUBLISHED=ghcr.io/crashtest00/ai-gang/memory-proposer
pull_proposer() {
  local git=(git --no-optional-locks -c "safe.directory=$VERTAIR_ROOT" -C "$VERTAIR_ROOT") changes tag image
  [[ "$(docker version --format '{{.Server.Arch}}' 2>/dev/null)" == "amd64" ]] || return 1
  changes="$("${git[@]}" status --porcelain -- "$PROPOSER_DIR" 2>/dev/null)" && [[ -z "$changes" ]] || return 1
  tag="$("${git[@]}" rev-parse --verify -q "HEAD:$PROPOSER_DIR" 2>/dev/null)" || return 1
  image="$PROPOSER_PUBLISHED:$tag"
  timeout 600 docker pull -q "$image" >/dev/null 2>&1 || return 1
  docker tag "$image" vertair-memory-proposer || return 1
  # The local name is enough; a second one would only outlive a teardown.
  docker rmi "$image" >/dev/null 2>&1 || true
  log "memory-proposer's image pulled: $image"
}

# Pulled or built, not started.
if ! pull_proposer; then
  log "no published memory-proposer image for this checkout could be pulled; building it here, which takes tens of minutes"
  compose_in services/memory build memory-proposer \
    || die "memory-proposer's image did not build"
fi

# On an upgrade, the memory-indexer of the version being replaced is still
# running, and it keeps running until step 9 starts the new one. The `up`
# below runs Memory's migrations; once `index` 0005 makes `embedding_model`
# required, every insert by the old indexer fails, and its failure handler
# deletes the units of the source that changed. So it is stopped first.
# `compose stop` stops nothing and succeeds when there is no such container,
# as on a first install. A stop by hand also keeps `restart: unless-stopped`
# from bringing it back. Step 9 starts the new indexer.
compose_in services/memory stop memory-indexer \
  || die "could not stop the running memory-indexer; Memory's migrations were not run, because the old indexer would delete index units once they had"
log "memory-indexer is stopped until step 9, so no old indexer runs against the migrated schema"

# Memory's images are built one at a time: `vertair-memory`, which migrate,
# memory-copier, memory-api, memory-extraction, memory-indexer and
# memory-semantics all name, once through `migrate`, then memory-extractor's
# own. `up --build` would build the shared image once per service instead.
compose_in services/memory build migrate \
  || die "Memory did not start"
compose_in services/memory build memory-extractor \
  || die "Memory did not start"

# Every service in services/memory/docker-compose.yml except memory-indexer,
# memory-proposer and memory-semantics. No `--build`: the images were built
# above, and `up` still replaces a container whose image changed.
compose_in services/memory up -d \
  memory-postgres migrate memory-copier memory-api memory-extraction memory-extractor \
  || die "Memory did not start"

for _ in $(seq 1 60); do
  if memory_running --without-indexer && docker exec memory-api curl -fsS http://localhost:9200/health >/dev/null 2>&1; then
    log "Memory is answering /health and its four other long-running containers are running; memory-indexer, memory-proposer and memory-semantics are held until step 9, after the project container is up"
    status service memory healthy
    end_step start-memory
    exit 0
  fi
  sleep 2
done

status service memory unhealthy
die "Memory did not come up within 120s (memory-api answering /health, the four long-running containers other than memory-indexer, memory-proposer and memory-semantics running)"
