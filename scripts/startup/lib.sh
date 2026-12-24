#!/usr/bin/env bash
# Shared helpers for the platform startup steps. Sourced, never executed.
#
# Every step script under scripts/startup/ sources this, so the checkout
# root, the logging format, the .env reader and the status-record calls
# are defined once.

# VERTAIR_ROOT is the operator's checkout — the directory holding
# docker-compose.yml, .env and vertair.config.json. Inside the Vertair
# container it is the same absolute path as on the host, because the
# checkout is mounted at its own path (see the root docker-compose.yml).
# VERTAIR_ROOT, VERTAIR_ENV_FILE, VERTAIR_CONFIG_FILE and VERTAIR_STATE_DIR
# are all overridable so the test suite can drive these steps against a
# temporary tree instead of the real checkout — the same reason
# scripts/init-project.sh takes VERTAIR_PROJECTS_DIR and
# VERTAIR_PROJECTS_CONFIG.
STARTUP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
VERTAIR_ROOT="${VERTAIR_ROOT:-$(cd "$STARTUP_DIR/../.." && pwd)}"

VERTAIR_ENV_FILE="${VERTAIR_ENV_FILE:-$VERTAIR_ROOT/.env}"
VERTAIR_ENV_TEMPLATE="${VERTAIR_ENV_TEMPLATE:-$VERTAIR_ROOT/.env.template}"
VERTAIR_CONFIG_FILE="${VERTAIR_CONFIG_FILE:-$VERTAIR_ROOT/vertair.config.json}"
VERTAIR_STATE_DIR="${VERTAIR_STATE_DIR:-$VERTAIR_ROOT/.vertair}"
VERTAIR_STATUS_FILE="$VERTAIR_STATE_DIR/status.json"
VERTAIR_IDENTITY_FILE="$VERTAIR_STATE_DIR/config-identity.json"

# The one address an operator opens. The core service's `api` service
# publishes 127.0.0.1:9100 (services/core/docker-compose.yml)
# and Django's admin site is mounted at /django-admin/
# (services/core/core/urls.py). status.sh holds
# the value, since it is what writes it into the status record.
VERTAIR_ADMIN_URL="$("$STARTUP_DIR/status.sh" admin-url)"

# Every step's log goes to two places: the caller's own output, and
# .vertair/startup.log. The Vertair container tails that file to its
# stdout while the Initialization Agent works, which is how a
# `docker compose up` in the foreground shows each step as it happens —
# the agent's own tool output never reaches the container's stdout.
VERTAIR_LOG_FILE="$VERTAIR_STATE_DIR/startup.log"

# Everything the Initialization Agent printed, stdout and stderr together.
# The agent's output is the only account of why it stopped where it did,
# and until it was captured here it existed only on the container's
# stdout — gone with the container, and never in the checkout at all. A
# run that ends with the record still saying in-progress is exactly the
# case where that account is the whole diagnosis, so it has to outlive
# the container like the other records do. It is written owner-readable
# only: unlike the step log, which holds only lines the steps chose to
# print, this is an unfiltered transcript and nothing here filters it.
VERTAIR_AGENT_LOG_FILE="$VERTAIR_STATE_DIR/agent.log"

# Where the run before this one is kept. A run's records are the only
# account of what it did, and they outlive the container that wrote them:
# they are in the operator's checkout, outside every container, and
# nothing in this flow deletes them. Starting a new run would overwrite
# them, so the previous run's status record and log are moved here first
# — which is what makes the evidence of a failed run survive the re-run
# that follows it.
VERTAIR_PREVIOUS_DIR="$VERTAIR_STATE_DIR/previous"

# Moves the previous run's records aside, if there are any. Called once,
# by the entrypoint, before a new run's record is created.
keep_previous_run() {
  if [[ ! -f "$VERTAIR_STATUS_FILE" && ! -f "$VERTAIR_LOG_FILE" && ! -f "$VERTAIR_AGENT_LOG_FILE" ]]; then
    return 0
  fi
  mkdir -p "$VERTAIR_PREVIOUS_DIR"
  if [[ -f "$VERTAIR_STATUS_FILE" ]]; then
    mv -f "$VERTAIR_STATUS_FILE" "$VERTAIR_PREVIOUS_DIR/status.json"
  fi
  if [[ -f "$VERTAIR_LOG_FILE" ]]; then
    mv -f "$VERTAIR_LOG_FILE" "$VERTAIR_PREVIOUS_DIR/startup.log"
  fi
  if [[ -f "$VERTAIR_AGENT_LOG_FILE" ]]; then
    mv -f "$VERTAIR_AGENT_LOG_FILE" "$VERTAIR_PREVIOUS_DIR/agent.log"
  fi
  return 0
}

log_line() {
  local line="$1"
  if [[ -d "$VERTAIR_STATE_DIR" ]]; then
    printf '%s\n' "$line" >> "$VERTAIR_LOG_FILE" 2>/dev/null || true
  fi
}

# While the Vertair container is tailing the log file to its own stdout,
# that tail is the only path to it: printing here as well would show the
# operator every line twice. Run anywhere else — by hand, by the agent as
# a tool call, by a test — the log file is not being tailed and these
# print directly.
log() {
  local line
  line="$(printf '[startup] %s' "$*")"
  [[ "${VERTAIR_LOG_TAILED:-0}" == "1" ]] || printf '%s\n' "$line"
  log_line "$line"
}

warn() {
  local line
  line="$(printf '[startup] %s' "$*")"
  [[ "${VERTAIR_LOG_TAILED:-0}" == "1" ]] || printf '%s\n' "$line" >&2
  log_line "$line"
}

# Ends the run. The message goes to stderr and to the status record, so a
# reader of either learns the same thing.
die() {
  warn "ERROR: $*"
  if [[ -d "$VERTAIR_STATE_DIR" ]]; then
    "$STARTUP_DIR/status.sh" fail "$*" || true
  fi
  exit 1
}

require_command() {
  local cmd="$1"
  command -v "$cmd" >/dev/null 2>&1 || die "required command '$cmd' is not on PATH"
}

# Reads a KEY=value file without executing it — a configuration or
# environment file is data. Values keep their exact bytes, except that a
# single matching pair of surrounding quotes is removed, which is what
# Docker Compose's own env_file reader does.
env_file_get() {
  local file="$1" name="$2"
  [[ -f "$file" ]] || return 1
  local line value
  line="$(grep -E "^[[:space:]]*${name}=" "$file" | tail -n 1 || true)"
  [[ -n "$line" ]] || return 1
  value="${line#*=}"
  if [[ ${#value} -ge 2 && "${value:0:1}" == '"' && "${value: -1}" == '"' ]]; then
    value="${value:1:${#value}-2}"
  elif [[ ${#value} -ge 2 && "${value:0:1}" == "'" && "${value: -1}" == "'" ]]; then
    value="${value:1:${#value}-2}"
  fi
  printf '%s' "$value"
}

# The effective value of a platform .env variable: what .env says, or the
# contract's default when .env is silent and the contract has one.
env_value() {
  local name="$1" value
  if value="$(env_file_get "$VERTAIR_ENV_FILE" "$name")"; then
    if [[ -n "$value" ]]; then
      printf '%s' "$value"
      return 0
    fi
  fi
  local kind var default
  while read -r kind var default; do
    if [[ "$kind" == "OPTIONAL" && "$var" == "$name" ]]; then
      printf '%s' "$default"
      return 0
    fi
  done < <("$STARTUP_DIR/env-contract.sh")
  printf ''
}

# The name of the Claude credential an authentication method requires: the
# <NAME> of the contract's `REQUIRED_IN_METHOD <method> <NAME>` line.
# Nothing outside env-contract.sh writes those names.
auth_credential_name() {
  local method="$1" kind first second
  while read -r kind first second; do
    if [[ "$kind" == "REQUIRED_IN_METHOD" && "$first" == "$method" ]]; then
      printf '%s' "$second"
      return 0
    fi
  done < <("$STARTUP_DIR/env-contract.sh")
  die "the env contract names no credential for authentication method '$method'"
}

status() {
  "$STARTUP_DIR/status.sh" "$@"
}

# Announces a step and marks it in progress. Every step script calls this
# once, first, with its own id, so the log and the status record agree on
# where the run is.
begin_step() {
  local id="$1"
  local number description
  number="$("$STARTUP_DIR/steps.sh" number "$id")" || die "unknown startup step '$id'"
  description="$("$STARTUP_DIR/steps.sh" describe "$id")"
  log "step ${number}: ${description}"
  status step-start "$id"
}

end_step() {
  local id="$1"
  status step-done "$id"
}

# The five configured values, read back through the same validator that
# gated the run. Steps call this rather than parsing the configuration
# themselves, so no step can act on a value the validator never approved.
# Sets PROJECT_NAME, PROJECT_TYPE, PROJECT_STACK, REPOSITORY_URL and
# AUTH_METHOD.
load_decisions() {
  local output key value
  output="$("$STARTUP_DIR/validate-config.sh")" || exit 1
  PROJECT_NAME=""; PROJECT_TYPE=""; PROJECT_STACK=""; REPOSITORY_URL=""; AUTH_METHOD=""
  while IFS='=' read -r key value; do
    case "$key" in
      PROJECT_NAME) PROJECT_NAME="$value" ;;
      PROJECT_TYPE) PROJECT_TYPE="$value" ;;
      PROJECT_STACK) PROJECT_STACK="$value" ;;
      REPOSITORY_URL) REPOSITORY_URL="$value" ;;
      AUTH_METHOD) AUTH_METHOD="$value" ;;
    esac
  done <<< "$output"
  [[ -n "$PROJECT_NAME" && -n "$PROJECT_TYPE" && -n "$PROJECT_STACK" && -n "$REPOSITORY_URL" && -n "$AUTH_METHOD" ]] \
    || die "configuration validation did not produce the expected decisions"
}

# The shared harness volume every project container mounts its own
# subdirectory of, at the agent harness's `projects/` directory (Durable
# Agent Session Record REQ-01). Created by start-memory.sh;
# scripts/init-project.sh refuses to generate a project without it.
VERTAIR_HARNESS_VOLUME=vertair-harness

# Memory is up when all seven of its long-running containers are running:
# the copier, which keeps the archive; the API, which serves it and answers
# retrieval; the extraction dispatcher; the extractor, which parses files for
# it; the indexer, which keeps the corpus index; the proposal model, which
# the semantic layer calls; and the semantic layer, which keeps the derived
# statements. (`migrate` is one-shot and `memory-postgres` is the database;
# neither is checked here.) The proposal model counts when it is running,
# whether or not its model loaded: when it did not, it reports why, and
# everything else in Memory works without it (Assertions REQ-05).
#
# `memory_running` alone checks all seven; confirm-health.sh's `memory` check
# calls it that way. `memory_running --without-indexer` checks the first four
# only: start-memory.sh (step 6) holds the indexer, the proposal model and
# the semantic layer back until step 9 has the project container up, because
# their embedding, model loading and inference work starve the host while
# the project image builds, so step 6 cannot wait for them. Nothing else uses
# the flag.
memory_running() {
  local name names=(memory-copier memory-api memory-extraction memory-extractor)
  if [[ "${1:-}" != "--without-indexer" ]]; then
    names+=(memory-indexer memory-proposer memory-semantics)
  fi
  for name in "${names[@]}"; do
    [[ "$(docker inspect -f '{{.State.Running}}' "$name" 2>/dev/null)" == "true" ]] || return 1
  done
}

# True when the indexer container is running. Used by start-project.sh
# (step 9) after it starts the indexer.
memory_indexer_running() {
  [[ "$(docker inspect -f '{{.State.Running}}' memory-indexer 2>/dev/null)" == "true" ]]
}

# True when the proposal model's container is running. Used by
# start-project.sh (step 9) after it starts it.
memory_proposer_running() {
  [[ "$(docker inspect -f '{{.State.Running}}' memory-proposer 2>/dev/null)" == "true" ]]
}

# True when the semantic layer's container is running. Used by
# start-project.sh (step 9) after it starts it.
memory_semantics_running() {
  [[ "$(docker inspect -f '{{.State.Running}}' memory-semantics 2>/dev/null)" == "true" ]]
}

# `docker compose` run exactly where an operator would run it: from the
# service's own directory, so the project name, the .env it interpolates
# and every relative bind mount are what that compose file expects.
compose_in() {
  local dir="$1"; shift
  ( cd "$VERTAIR_ROOT/$dir" && docker compose "$@" )
}

# The Django API of the core service, answering its own health
# endpoint from inside its container. Both the step that restarts it and
# the step that confirms health ask the same question the same way.
workitem_api_healthy() {
  docker exec core-api curl -fsS http://localhost:9100/health
}

# One project's command channel in the core service: the stream its
# commands are written to, and the consumer group its consumers read them
# through (services/core/workitems/stream_topology.py —
# command_stream_name and COMMAND_GROUP).
WORKITEM_COMMAND_GROUP="core"

workitem_command_stream() {
  printf 'vertair:workitems:%s' "$1"
}

# True when the core service is actually consuming a project's
# commands. Its consumers process creates that project's consumer group
# as it starts (workitems/streams.py, XGROUP CREATE with MKSTREAM), so
# the group's presence is the one observable fact that says the project
# is being served. Without it, every command written for that project
# waits on the stream undelivered and nothing anywhere reports an error.
#
# `grep -x` here, not `grep -qx`: XINFO GROUPS lists the target group
# alongside sibling fields (consumers, pending, and more, after it), so
# a quiet grep that stops reading the moment it finds the group can still
# be mid-pipe when redis-cli or the group's own writer is scheduled back
# in to send the rest — closing its end of the pipe under it and handing
# it SIGPIPE. Under `set -o pipefail` that turns a group that was found
# into a wait failure: the pipeline reports the producer's 141, not
# grep's own success. Reading to EOF, with output thrown away instead of
# suppressed, removes the only thing pipefail had to complain about.
workitem_commands_consumed() {
  local project="$1"
  docker exec vertair-redis redis-cli XINFO GROUPS "$(workitem_command_stream "$project")" 2>/dev/null \
    | grep -x "$WORKITEM_COMMAND_GROUP" >/dev/null
}

# Retries a condition until it holds, or gives up. The attempt count is
# the caller's; both it and the pause between attempts are overridable
# through the environment, so a test can drive a wait that never succeeds
# without sitting out the real timeout — the same reason VERTAIR_ROOT and
# VERTAIR_STATE_DIR are overridable.
wait_until() {
  local attempts="${VERTAIR_WAIT_ATTEMPTS:-$1}"; shift
  local interval="${VERTAIR_WAIT_INTERVAL:-2}"
  local attempt
  for ((attempt = 0; attempt < attempts; attempt++)); do
    if "$@" >/dev/null 2>&1; then
      return 0
    fi
    sleep "$interval"
  done
  return 1
}
