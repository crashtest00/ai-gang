#!/usr/bin/env bash
# Builds each service's own environment file from the platform .env, so
# the operator edits one file and nothing else.
#
# Three files are produced:
#
#   services/core/.env — generated in full, every run. Its
#     PostgreSQL, Redis and Django settings all come from the platform
#     .env or from scripts/startup/env-contract.sh's defaults. Docker
#     Compose reads this same file twice: as the services' env_file, and
#     as the interpolation source for the ${PGUSER}/${PGPASSWORD}/
#     ${PGDATABASE} references in that stack's docker-compose.yml.
#
#     It also carries VERTAIR_PROJECTS_UID and VERTAIR_PROJECTS_GID, the
#     owner of the host's projects/ directory, read from it every run. The
#     librarian's `user:` interpolates both, so it writes into a project's
#     checkout as the user who owns it, on any host.
#
#     Alongside that, it checks every projects/*/src against projects/'s
#     owner. Where one differs, it prints a WARNING to stderr naming the
#     project and the chown that fixes it, and carries on: that project's
#     agent image runs as its src/ owner, so the librarian's deliveries into
#     it would fail or leave files the agent cannot edit.
#
#     It also carries every configured JIRA_*_FIELD_ID (workitems/
#     jira_interpret.py and workitems/webhook_consumer.py both read these
#     via os.environ — Story schema fields, the five-field Release schema
#     BUGFIXES.md BF-01 added, and the Agent/Blocked fields) and
#     WEBHOOK_SECRET (workitems/views.py's jira_webhook view, also read via
#     os.environ). These are genuinely optional — a local-mode-only
#     deployment never sets them — so each is copied from the platform
#     .env only when set there; an unset one is left out of the generated
#     file entirely rather than written empty, same as an unset one is
#     absent from .env itself.
#
#     It also carries the three Jira credentials, JIRA_URL, JIRA_EMAIL and
#     JIRA_TOKEN (JIRA_CREDENTIAL_VARS below; workitems/jira_client.py reads
#     them via os.environ). They are optional for the same reason and
#     copied the same way: only when set.
#
#     It also carries the three settings that place Core behind a reverse
#     proxy (Login and Remote Access REQ-05): CORE_PUBLIC_ORIGINS and
#     CORE_TRUSTED_PROXIES, which core/settings.py reads, and
#     CORE_PUBLISH_ADDRESS, which start-core.sh reads to publish Core's port
#     on one more address. Each is copied only when set, as WEBHOOK_SECRET is,
#     so an install that sets none gets the same file as before and Core
#     answers on loopback only. validate-env.sh has already refused a value
#     Core or Docker could not use.
#
#   services/memory/.env — generated in full, every run, like the core
#     service's. Memory's database credential and Django secret key are its
#     own (Durable Agent Session Record REQ-02): the platform .env's
#     MEMORY_PGPASSWORD and MEMORY_DJANGO_SECRET_KEY. Its role, database and
#     host are fixed, Memory's own, and name nothing of the core service's.
#     The same three values are also written as POSTGRES_USER/POSTGRES_PASSWORD/
#     POSTGRES_DB, which memory-postgres reads through its env_file: its
#     compose file interpolates none of its credentials from the caller's
#     environment, which at platform startup holds the core service's
#     PGPASSWORD.
#
#     It also carries MEMORY_INDEXER_CPUS and MEMORY_INDEXER_EMBED_THREADS,
#     the memory-indexer's CPU limit and embedding threads, which Memory's
#     docker-compose.yml interpolates from this file (default 2 and 2, for
#     a small host). Like WEBHOOK_SECRET, each is copied only when the
#     platform .env sets it, so an install that sets neither gets the same
#     file as before.
#
#   services/scrummaster/.env — updated in place, never rewritten, so a
#     value already set directly in that file by hand, or by its own
#     .env.example default, survives a re-run. Only the keys this flow
#     owns are set. (From v5.2: scripts/create-jira-fields.sh and
#     scripts/create-release-fields.sh write their field ids into the
#     platform .env instead, which this script carries into
#     services/core/.env above, not into this file —
#     canonical-delivery-state.md REQ-10.)
#
#     VERTAIR_HOME is the one that matters most: ScrumMaster's compose file
#     resolves /projects and /agent-docs from ${VERTAIR_HOME:-$HOME/vertair},
#     and the daemon evaluates that path on the host. Left unset, the
#     daemon would create two empty directories and ScrumMaster would come
#     up healthy and blind — able to see neither the project workspaces it
#     searches for BLOCKED markers nor the agent definitions it validates
#     paths against.
#
#     JENKINS_URL is the address ScrumMaster triggers the release-flow jobs
#     at, and ScrumMaster refuses to start without it. This flow fills it in
#     only when the file has no value for it (the line is missing, empty or
#     only blanks), with http://vertair-jenkins:8080: Jenkins' container name
#     on the shared vertair network (jenkins/docker-compose.yml). It is never
#     copied from the platform .env, whose JENKINS_URL is Jenkins' public
#     address, the one GitHub's webhook calls. A value already there, set by
#     hand for a Jenkins at another address, is left exactly as it is and is
#     never printed, since it may carry a token.
#
# Every derived file carries secrets copied from .env, and all three
# (services/core/.env, services/memory/.env, services/scrummaster/.env) are
# ignored by git (the repository's .gitignore ignores .env at every level). They
# are written 0600.
#
# One more file is written: the PM Agents' harness credential (PM Agents
# REQ-02), services/pm-agents/harness/<VAR>, where <VAR> is the variable
# env-contract.sh's REQUIRED_IN_METHOD names for the configured
# `authMethod` (ANTHROPIC_API_KEY or CLAUDE_CODE_OAUTH_TOKEN). It holds that
# variable's value from the platform .env, is written 0600 and owned by the
# owner of projects/, and the file another method would use is removed, so a
# change of method leaves no stale credential behind. That directory's own
# .gitignore keeps the file out of git and ../.dockerignore out of the image.
# Its value is never printed: only the path is logged.

set -euo pipefail

STARTUP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib.sh
source "$STARTUP_DIR/lib.sh"

WIS_DIR="$VERTAIR_ROOT/services/core"
SM_DIR="$VERTAIR_ROOT/services/scrummaster"
MEMORY_DIR="$VERTAIR_ROOT/services/memory"

# Every JIRA_*_FIELD_ID workitems/jira_interpret.py and
# workitems/webhook_consumer.py read via os.environ (grepped from both —
# see this file's header comment). `core` is their only reader (V5.1
# REQ-01, REQ-06); one platform .env configures them under its own names.
# The three Jira credentials workitems/jira_client.py reads via os.environ
# (V5.1 REQ-01, REQ-06). An array literal, on JIRA_FIELD_ID_VARS' pattern
# below, so setup/graphs/engine's copied-through check can read the set out of
# this file instead of being told it.
JIRA_CREDENTIAL_VARS=(
  JIRA_URL
  JIRA_EMAIL
  JIRA_TOKEN
)

JIRA_FIELD_ID_VARS=(
  JIRA_AGENT_FIELD_ID
  JIRA_BLOCKED_FIELD_ID
  JIRA_VALUE_HYPOTHESIS_FIELD_ID
  JIRA_TEST_MEASUREMENT_FIELD_ID
  JIRA_BEHAVIOR_FIELD_ID
  JIRA_AC_FIELD_ID
  JIRA_CONSTRAINTS_FIELD_ID
  JIRA_EDGE_CASES_FIELD_ID
  JIRA_OUT_OF_SCOPE_FIELD_ID
  JIRA_TARGET_PROJECT_FIELD_ID
  JIRA_RELEASE_NOTES_FIELD_ID
  JIRA_CANDIDATE_SHA_FIELD_ID
  JIRA_BUILD_IDENTIFIER_FIELD_ID
  JIRA_PREVIEW_URL_FIELD_ID
)

# The memory-indexer's resource caps (services/memory/docker-compose.yml
# interpolates both, defaulting each to 2). Optional and copied through into
# services/memory/.env only when set, as WEBHOOK_SECRET is. Named
# apart from MEMORY_EMBED_THREADS, which every Memory service reads through
# its env_file, so raising the indexer's threads leaves memory-api uncapped.
MEMORY_INDEXER_VARS=(
  MEMORY_INDEXER_CPUS
  MEMORY_INDEXER_EMBED_THREADS
)

# Sets one KEY=value in a file, replacing an existing assignment or
# appending a new one, and leaving every other line untouched.
set_env_var() {
  local file="$1" name="$2" value="$3" tmp
  touch "$file"
  if grep -qE "^[[:space:]]*${name}=" "$file"; then
    tmp="$(mktemp)"
    awk -v name="$name" -v value="$value" '
      $0 ~ "^[[:space:]]*" name "=" { if (!done) { print name "=" value; done = 1 } ; next }
      { print }
      END { if (!done) print name "=" value }
    ' "$file" > "$tmp"
    mv "$tmp" "$file"
  else
    printf '%s=%s\n' "$name" "$value" >> "$file"
  fi
}

# --- core service -----------------------------------------------------
[[ -d "$WIS_DIR" ]] || die "core service directory missing at $WIS_DIR"

# The owner of the project checkouts the librarian delivers into: the
# projects/ directory that holds them, or, before it exists, the checkout
# that will. Read the way scripts/startup/entrypoint.sh reads the user
# every startup step, and so every project it creates, runs as.
PROJECTS_OWNER_DIR="$VERTAIR_ROOT/projects"
[[ -d "$PROJECTS_OWNER_DIR" ]] || PROJECTS_OWNER_DIR="$VERTAIR_ROOT"
PROJECTS_UID="$(stat -c %u "$PROJECTS_OWNER_DIR")"
PROJECTS_GID="$(stat -c %g "$PROJECTS_OWNER_DIR")"

# Each project's agent image runs as the owner of that project's src/
# (init-project.sh builds it that way), while the librarian runs as the
# owner of projects/. When the two differ, a delivery fails with EACCES or
# writes files the agent cannot edit. Warn, name the fix, and carry on, so
# an install with several projects keeps starting.
for project_src in "$VERTAIR_ROOT"/projects/*/src; do
  [[ -d "$project_src" ]] || continue
  src_uid="$(stat -c %u "$project_src")"
  src_gid="$(stat -c %g "$project_src")"
  if [[ "$src_uid" != "$PROJECTS_UID" || "$src_gid" != "$PROJECTS_GID" ]]; then
    project_name="$(basename "$(dirname "$project_src")")"
    echo "WARNING: projects/$project_name/src is owned by $src_uid:$src_gid but projects/ is owned by $PROJECTS_UID:$PROJECTS_GID; the librarian and that project's agent image must run as the same owner. Fix: chown -R $PROJECTS_UID:$PROJECTS_GID projects/$project_name, then re-run init-project so its image is rebuilt." >&2
  fi
done

WIS_ENV="$WIS_DIR/.env"
WIS_TMP="$(mktemp)"
{
  echo "# Generated by scripts/startup/derive-env.sh from the platform .env."
  echo "# Edit ../../.env and re-run platform startup; edits here are overwritten."
  echo "PGHOST=$(env_value PGHOST)"
  echo "PGPORT=$(env_value PGPORT)"
  echo "PGUSER=$(env_value PGUSER)"
  echo "PGPASSWORD=$(env_value PGPASSWORD)"
  echo "PGDATABASE=$(env_value PGDATABASE)"
  echo "DJANGO_SECRET_KEY=$(env_value DJANGO_SECRET_KEY)"
  echo "REDIS_HOST=vertair-redis"
  echo "REDIS_PORT=6379"
  echo "PORT=9100"
  echo "ASSERTION_RELAY_SECRET=$(env_value ASSERTION_RELAY_SECRET)"
  echo "VERTAIR_PROJECTS_UID=$PROJECTS_UID"
  echo "VERTAIR_PROJECTS_GID=$PROJECTS_GID"
  if webhook_secret="$(env_file_get "$VERTAIR_ENV_FILE" WEBHOOK_SECRET)" && [[ -n "$webhook_secret" ]]; then
    printf '%s=%s\n' WEBHOOK_SECRET "$webhook_secret"
  fi
  if core_public_origins="$(env_file_get "$VERTAIR_ENV_FILE" CORE_PUBLIC_ORIGINS)" && [[ -n "$core_public_origins" ]]; then
    printf '%s=%s\n' CORE_PUBLIC_ORIGINS "$core_public_origins"
  fi
  if core_trusted_proxies="$(env_file_get "$VERTAIR_ENV_FILE" CORE_TRUSTED_PROXIES)" && [[ -n "$core_trusted_proxies" ]]; then
    printf '%s=%s\n' CORE_TRUSTED_PROXIES "$core_trusted_proxies"
  fi
  if core_publish_address="$(env_file_get "$VERTAIR_ENV_FILE" CORE_PUBLISH_ADDRESS)" && [[ -n "$core_publish_address" ]]; then
    printf '%s=%s\n' CORE_PUBLISH_ADDRESS "$core_publish_address"
  fi
  for jira_credential_var in "${JIRA_CREDENTIAL_VARS[@]}"; do
    if jira_credential_value="$(env_file_get "$VERTAIR_ENV_FILE" "$jira_credential_var")" && [[ -n "$jira_credential_value" ]]; then
      printf '%s=%s\n' "$jira_credential_var" "$jira_credential_value"
    fi
  done
  for jira_var in "${JIRA_FIELD_ID_VARS[@]}"; do
    if jira_value="$(env_file_get "$VERTAIR_ENV_FILE" "$jira_var")" && [[ -n "$jira_value" ]]; then
      printf '%s=%s\n' "$jira_var" "$jira_value"
    fi
  done
} > "$WIS_TMP"
chmod 600 "$WIS_TMP"
mv "$WIS_TMP" "$WIS_ENV"
chmod 600 "$WIS_ENV"
log "wrote $WIS_ENV"

# --- Memory -----------------------------------------------------------
[[ -d "$MEMORY_DIR" ]] || die "Memory directory missing at $MEMORY_DIR"

MEMORY_ENV="$MEMORY_DIR/.env"
MEMORY_TMP="$(mktemp)"
{
  echo "# Generated by scripts/startup/derive-env.sh from the platform .env."
  echo "# Edit ../../.env and re-run platform startup; edits here are overwritten."
  echo "PGHOST=memory-postgres"
  echo "PGPORT=5432"
  echo "PGUSER=memory"
  echo "PGPASSWORD=$(env_value MEMORY_PGPASSWORD)"
  echo "PGDATABASE=memory"
  echo "POSTGRES_USER=memory"
  echo "POSTGRES_PASSWORD=$(env_value MEMORY_PGPASSWORD)"
  echo "POSTGRES_DB=memory"
  echo "DJANGO_SECRET_KEY=$(env_value MEMORY_DJANGO_SECRET_KEY)"
  echo "ASSERTION_RELAY_SECRET=$(env_value ASSERTION_RELAY_SECRET)"
  for memory_indexer_var in "${MEMORY_INDEXER_VARS[@]}"; do
    if memory_indexer_value="$(env_file_get "$VERTAIR_ENV_FILE" "$memory_indexer_var")" && [[ -n "$memory_indexer_value" ]]; then
      printf '%s=%s\n' "$memory_indexer_var" "$memory_indexer_value"
    fi
  done
} > "$MEMORY_TMP"
chmod 600 "$MEMORY_TMP"
mv "$MEMORY_TMP" "$MEMORY_ENV"
chmod 600 "$MEMORY_ENV"
log "wrote $MEMORY_ENV"

# --- ScrumMaster -------------------------------------------------------
[[ -d "$SM_DIR" ]] || die "ScrumMaster directory missing at $SM_DIR"

SM_ENV="$SM_DIR/.env"
if [[ ! -f "$SM_ENV" ]]; then
  if [[ -f "$SM_DIR/.env.example" ]]; then
    cp "$SM_DIR/.env.example" "$SM_ENV"
    log "created $SM_ENV from .env.example"
  else
    : > "$SM_ENV"
    log "created empty $SM_ENV"
  fi
fi
chmod 600 "$SM_ENV"

set_env_var "$SM_ENV" VERTAIR_HOME "$VERTAIR_ROOT"
set_env_var "$SM_ENV" REDIS_HOST vertair-redis
set_env_var "$SM_ENV" REDIS_PORT 6379
set_env_var "$SM_ENV" PORT 9000
log "set VERTAIR_HOME=$VERTAIR_ROOT in $SM_ENV"

# ScrumMaster refuses to start without JENKINS_URL. Filled in only when the
# file has no value for it; an existing value is kept and never printed.
# Blanks, and a pair of double or single quotation marks holding nothing but
# blanks (JENKINS_URL="", JENKINS_URL=' '), count as no value: dotenv reads
# each as empty or blank, and ScrumMaster would refuse to start.
SM_JENKINS_URL="http://vertair-jenkins:8080"
SM_JENKINS_URL_NO_VALUE='^[[:space:]]*JENKINS_URL=[[:space:]]*("[[:space:]]*"|'"'"'[[:space:]]*'"'"')?[[:space:]]*$'
if ! grep -E '^[[:space:]]*JENKINS_URL=' "$SM_ENV" | grep -qvE "$SM_JENKINS_URL_NO_VALUE"; then
  set_env_var "$SM_ENV" JENKINS_URL "$SM_JENKINS_URL"
  log "set JENKINS_URL=$SM_JENKINS_URL in $SM_ENV"
fi

# --- PM Agents' harness credential ------------------------------------
# The configured method, through the same validator that gated the run (the
# entrypoint runs validate-config.sh and validate-env.sh before this step, so
# the variable is present and filled in).
load_decisions
HARNESS_DIR="$VERTAIR_ROOT/services/pm-agents/harness"
HARNESS_VAR="$(auth_credential_name "$AUTH_METHOD")"
mkdir -p "$HARNESS_DIR"

# A missing or empty value stops the run rather than writing an empty file.
HARNESS_VALUE="$(env_value "$HARNESS_VAR")"
[[ -n "$HARNESS_VALUE" ]] || die "$HARNESS_VAR is missing or empty in $VERTAIR_ENV_FILE; authMethod needs it for the PM Agents' harness credential"
HARNESS_FILE="$HARNESS_DIR/$HARNESS_VAR"
HARNESS_TMP="$(mktemp "$HARNESS_DIR/.$HARNESS_VAR.XXXXXX")"
chmod 600 "$HARNESS_TMP"
printf '%s' "$HARNESS_VALUE" > "$HARNESS_TMP"
unset HARNESS_VALUE
# Startup runs as the checkout's owner (entrypoint.sh step 1), who owns
# projects/ in an ordinary install, so the file is already theirs. Only a
# root-owned checkout runs this as root, and then it is handed over here.
if [[ "$(id -u)" == "0" ]]; then
  chown "$PROJECTS_UID:$PROJECTS_GID" "$HARNESS_TMP"
fi
mv "$HARNESS_TMP" "$HARNESS_FILE"
log "wrote $HARNESS_FILE"

while read -r kind _method other_var; do
  [[ "$kind" == "REQUIRED_IN_METHOD" && "$other_var" != "$HARNESS_VAR" ]] || continue
  if [[ -e "$HARNESS_DIR/$other_var" ]]; then
    rm -f "$HARNESS_DIR/$other_var"
    log "removed $HARNESS_DIR/$other_var, left by another authentication method"
  fi
done < <("$STARTUP_DIR/env-contract.sh")
