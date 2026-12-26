#!/usr/bin/env bash
# Step 9 — build and start the project container, reload the services
# that read the project list at startup, then start Memory's indexer and semantic layer.
#
# The container's own entrypoint starts the agent runtime (setup/runtime/
# main.ts, under tini, named `subscriber` in pm2) on every start, so there
# is no post-start command for anyone to run.
#
# The reload at the end is the rest of this step. Two services read
# services/scrummaster/config/projects.json once, when they start, and
# both were started before step 7 registered the configured project in
# it:
#
#   - ScrumMaster creates each configured project's streams and consumer
#     groups from that file at startup;
#
#   - the core service does the same from the same file — its
#     consumers process creates each project's command and webhook
#     consumer groups and the work-tracker writer's event-stream group
#     (`jira-writer`), and one `core-a2a-archive` consumer per gateway
#     and agent-channel stream, as it starts, and its API process caches the
#     project list the first time it is asked for it, which step 3's own
#     health check already did.
#
# Until each of them re-reads the file, a story written for this project
# is dispatched and then goes nowhere: its follow-up commands land
# durably on the project's command stream with no consumer group to read
# them, no subtask is ever persisted, and no agent runs — the one failure
# mode with no error anywhere. Restarting is how they re-read.
#
# The outbox relay is deliberately not restarted: it takes each row's
# project from the row itself and never reads the project list.
#
# Last, the step starts `memory-indexer`, `memory-proposer` and then
# `memory-semantics`, which start-memory.sh (step 6) held back. The indexer's
# first pass embeds the platform corpus and the semantic layer's catch-up
# derives the whole corpus with inference; both are CPU-heavy, and the
# proposer loads its model into gigabytes of memory, so they start only once
# the project container is built and running. The proposer starts before the
# semantic layer, which calls it (Assertions REQ-04); the step waits for it
# to be running, not for its model to load, since proposal being unavailable
# holds nothing else back (REQ-05). Their images were built at step 6
# (`vertair-memory`, shared with the other Memory services, and the proposer's
# own `vertair-memory-proposer`), so no --build here. Step 10 still requires
# all three to be running.

set -euo pipefail
STARTUP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib.sh
source "$STARTUP_DIR/lib.sh"

begin_step start-project
require_command docker

load_decisions

PROJECT_DIR="projects/$PROJECT_NAME"
[[ -d "$VERTAIR_ROOT/$PROJECT_DIR" ]] || die "project directory $VERTAIR_ROOT/$PROJECT_DIR does not exist"
[[ -f "$VERTAIR_ROOT/$PROJECT_DIR/Dockerfile" ]] || die "$PROJECT_DIR/Dockerfile is missing — run the Dockerfile installation step first"

# A project works without its container engine: its verifiers then report what
# needs one as `unverifiable`. So an engine that cannot start is left out.
if ! compose_in "$PROJECT_DIR" up -d --build; then
  services="$(compose_in "$PROJECT_DIR" config --services)" || die "the project container did not start"
  grep -qx engine <<< "$services" || die "the project container did not start"
  mapfile -t others < <(grep -vxE 'engine|engine-disk' <<< "$services")
  (( ${#others[@]} )) && compose_in "$PROJECT_DIR" up -d --build "${others[@]}" || die "the project container did not start"
  warn "WARNING: $PROJECT_NAME runs without its container engine, which did not start: see the lines above. Its verifiers report what needs a running image as unverifiable. Correct the cause, then run \`docker compose up -d\` in $PROJECT_DIR"
fi

CONTAINER="${PROJECT_NAME}-dev"
for _ in $(seq 1 45); do
  if [[ "$(docker inspect -f '{{.State.Running}}' "$CONTAINER" 2>/dev/null)" == "true" ]]; then
    log "project container $CONTAINER is running"
    break
  fi
  sleep 2
done

[[ "$(docker inspect -f '{{.State.Running}}' "$CONTAINER" 2>/dev/null)" == "true" ]] \
  || { status service "$PROJECT_NAME" unhealthy; die "project container $CONTAINER is not running"; }

log "reloading ScrumMaster's project registry so it consumes '$PROJECT_NAME'"
compose_in services/scrummaster restart scrummaster || die "could not restart ScrumMaster"

log "reloading the core service's project registry so it consumes '$PROJECT_NAME'"
compose_in services/core restart api consumers \
  || die "could not restart the core service's API and consumers"

wait_until 45 workitem_api_healthy \
  || { status service core-api unhealthy; die "the core service did not answer /health again after its project registry was reloaded"; }

wait_until 30 workitem_commands_consumed "$PROJECT_NAME" \
  || die "the core service is not consuming '$PROJECT_NAME' after the reload — no '$WORKITEM_COMMAND_GROUP' consumer group on $(workitem_command_stream "$PROJECT_NAME")"

log "the core service is consuming commands for '$PROJECT_NAME'"

# The PM Agents container starts here, not at step 3 (Agent Runtime REQ-16):
# its entrypoint reads the project list once, at start, and starts a runtime
# for each project whose agents list names a PM Agent, so it must start after
# step 7 registered the project and after the reload above. Recreated, so a
# run that finds it already up still reads the current project list.
# --no-deps: step 3 started its dependency, the core service, with the published
# address's override file; letting this command recreate that service would
# drop the override, so only pm-agents is touched here.
log "starting the PM Agents container, after the reload of ScrumMaster and the core service"
compose_in services/core up -d --build --force-recreate --no-deps pm-agents \
  || die "the PM Agents container did not start"

pm_agents_running() {
  [[ "$(docker inspect -f '{{.State.Running}}' pm-agents 2>/dev/null)" == "true" ]]
}
wait_until 45 pm_agents_running \
  || { status service pm-agents unhealthy; die "the PM Agents container is not running after it was started"; }
log "the PM Agents container is running"

log "starting Memory's indexer, held back since step 6 so it would not compete with the project container's build"
compose_in services/memory up -d memory-indexer || die "Memory's indexer did not start"

wait_until 30 memory_indexer_running \
  || { status service memory unhealthy; die "memory-indexer is not running after it was started"; }
log "memory-indexer is running"

log "starting Memory's proposal model, held back since step 6, before the semantic layer that calls it"
compose_in services/memory up -d memory-proposer || die "Memory's proposal model did not start"

wait_until 30 memory_proposer_running \
  || { status service memory unhealthy; die "memory-proposer is not running after it was started"; }
log "memory-proposer is running; it loads its model and reports whether proposal is available on its own"

log "starting Memory's semantic layer, held back since step 6 for the same reason"
compose_in services/memory up -d memory-semantics || die "Memory's semantic layer did not start"

wait_until 30 memory_semantics_running \
  || { status service memory unhealthy; die "memory-semantics is not running after it was started"; }
log "memory-semantics is running"

end_step start-project
