#!/usr/bin/env bash
# init-project.sh
#
# Initialises a new Vertair project in local mode (local mode is the
# unconditional default; Jira mode cannot be chosen at init):
#   1. Prompts for project name
#   2. Creates the project folder under ~/vertair/projects/
#   3. Registers the project (local mode, no Jira project/workflow)
#
# Pass --connect-jira to additionally perform one-time Jira-instance
# bootstrapping for this project (connecting Jira is always a separate,
# later, explicitly-requested operation — never offered as part of the
# default interactive flow above):
#   4. Prompts for a Jira project key
#   5. Runs create-jira-fields.sh and create-release-fields.sh (both
#      idempotent — create missing fields, skip existing)
#   6. Registers the Jira webhook
#   7. Creates the Jira project (company-managed Kanban)
#   8. Creates the Vertair Kanban workflow (idempotent) and assigns it to the project
#   9. Adds all JIRA_*_FIELD_ID fields from the platform .env to
#      every screen in the new project (Stories, Tasks, Subtasks)
#
# Usage:
#   ./scripts/init-project.sh [--deployment TYPE] [--desktop-framework tauri|electron] [--connect-jira]
#   ./scripts/init-project.sh --config <file.json> [--connect-jira]
#
# --config <file>: read the project name, deployment target, and stack
# profile from a UTF-8 JSON file (schemaVersion 2; a "project" object with
# nonempty string fields "name", "type", "stack" — see
# setup/graphs/engine/lib/config/) instead of the interactive prompts and
# --deployment flag below. The file is validated — and any invalid input
# rejected, before this project's folder or any service is touched — by
# setup/graphs/engine/lib/config/cli.js, the same validation path a
# supported graph-workflow caller uses. A matching --deployment value is
# accepted; a conflicting one is rejected. Retrying with the same file
# resumes idempotently; retrying with a changed name/type/stack against an
# already-initialised project folder is refused before any further change.
#
# --config also replaces the three questions this script would otherwise
# ask, so an unattended run has nothing to type:
#   - The GitHub repository URL comes from the same file's optional
#     "repository" object ("url"), not from the prompt. With no
#     "repository" object and no terminal, the remote is skipped rather
#     than asked for.
#   - The fine-grained PAT comes from GH_TOKEN in the environment file
#     ($HQ_ENV, read as data — never executed) or from the environment
#     itself, not from the prompt. Without --config an exported GH_TOKEN
#     is deliberately ignored and the prompt is unchanged. With no
#     GH_TOKEN and no terminal, the remote is configured and nothing is
#     pushed.
#   - The final "Continue? [y/N]" confirmation is suppressed when there is
#     no terminal, so an EOF on stdin cannot be read as a refusal. Every
#     decision it covers came from the file and was validated first.
# The "next steps" list printed at the end likewise leaves out the steps
# --config's caller performs itself, except restarting pm-agents: a hand
# run with --config cannot be told apart from the full install's, so that
# step is always printed and says the full install does it by itself.
#
# A runnable example lives at scripts/init-project.example.json — copy it
# and edit "name" to try --config directly:
#   ./scripts/init-project.sh --config scripts/init-project.example.json
#
# "type" and "stack" are each one of a fixed, discrete set of identifiers —
# not free text — from the shipped target/stack compatibility catalog
# (setup/graphs/engine/lib/config/catalog.js). Today that catalog supports
# exactly one target and one stack for it:
#   "type":  "web"
#   "stack": "node-express" (the only stack profile supported for "web")
# catalog.js is the authoritative list as it grows — an unsupported value
# for either field is rejected with the current supported choices listed.
#
# Prerequisites:
#   - With --connect-jira: ~/vertair/.env contains JIRA_URL, JIRA_EMAIL, JIRA_TOKEN, HQ_URL
#   - ~/vertair/.env optionally contains JENKINS_GITHUB_USER (the GitHub username
#     behind Jenkins' github-token credential) — required to apply the beta/prod
#     merge-restriction branch protection from setup/JenkinsConfig.md §7. Without
#     it, dev/beta/prod are still created and dev protection is still applied, but
#     beta/prod protection is skipped with a warning (an incomplete restrictions
#     list would otherwise lock out every pusher, including Jenkins itself).

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(dirname "$SCRIPT_DIR")"
HQ_ENV="${HQ_ENV:-$HOME/vertair/.env}"
# canonical-delivery-state.md REQ-10, "The field ids reach `core`" —
# get_field_ids below reads the ids back out of the platform .env, where
# create-jira-fields.sh and create-release-fields.sh now write them and
# scripts/startup/derive-env.sh's JIRA_FIELD_ID_VARS loop reads them
# (OQ-09; v5.1 BUGFIXES BF-03).
FIELD_ID_ENV="$HQ_ENV"
# Overridable so tests can point this at a temp directory instead of the
# real projects/ tree — see setup/graphs/engine/test/config-init-cli.test.js.
PROJECTS_DIR="${VERTAIR_PROJECTS_DIR:-$REPO_ROOT/projects}"
DEPLOYMENT=""
DESKTOP_FRAMEWORK=""
CONNECT_JIRA=false
CONFIG_FILE=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --deployment) DEPLOYMENT="${2:?missing value for --deployment}"; shift 2 ;;
    --desktop-framework) DESKTOP_FRAMEWORK="${2:?missing value for --desktop-framework}"; shift 2 ;;
    --connect-jira) CONNECT_JIRA=true; shift ;;
    --config) CONFIG_FILE="${2:?missing value for --config}"; shift 2 ;;
    -h|--help)
      echo "Usage: $0 [--deployment TYPE] [--desktop-framework tauri|electron] [--connect-jira]"
      echo "       $0 --config <file.json> [--connect-jira]"
      exit 0
      ;;
    *) echo "Unknown argument: $1" >&2; exit 2 ;;
  esac
done

# --- Authentication method ---
# The method is a platform-wide decision, so it comes from the platform
# configuration — vertair.config.json at the checkout root, or the file
# VERTAIR_CONFIG_FILE names (platform startup sets it) — in every mode this
# script runs in, and never from a project's own --config file. It selects
# which credential the project's .env receives. With no valid platform
# configuration nothing is created: this runs ahead of every prompt and
# every write.
PLATFORM_CONFIG_FILE="${VERTAIR_CONFIG_FILE:-$REPO_ROOT/vertair.config.json}"
if [[ ! -f "$PLATFORM_CONFIG_FILE" ]]; then
  echo "Error: no platform configuration at $PLATFORM_CONFIG_FILE — copy vertair.config.template.json to vertair.config.json and fill it in." >&2
  exit 1
fi
if ! command -v node &> /dev/null; then
  echo "Error: this script reads the platform configuration with 'node', but it was not found on PATH." >&2
  exit 1
fi
PLATFORM_STDERR_FILE=$(mktemp)
if ! PLATFORM_OUTPUT=$(node "$REPO_ROOT/setup/graphs/engine/lib/config/cli.js" --platform "$PLATFORM_CONFIG_FILE" 2>"$PLATFORM_STDERR_FILE"); then
  echo "Error: $PLATFORM_CONFIG_FILE is not a valid platform configuration:" >&2
  cat "$PLATFORM_STDERR_FILE" >&2
  rm -f "$PLATFORM_STDERR_FILE"
  exit 1
fi
rm -f "$PLATFORM_STDERR_FILE"
AUTH_METHOD=""
while IFS='=' read -r platform_key platform_val; do
  [[ "$platform_key" == "AUTH_METHOD" ]] && AUTH_METHOD="$platform_val"
done <<< "$PLATFORM_OUTPUT"
unset platform_key platform_val
# The credential's name is the one scripts/startup/env-contract.sh declares
# for the method; it is written nowhere else.
CREDENTIAL_VAR="$(bash "$SCRIPT_DIR/startup/env-contract.sh" | awk -v m="$AUTH_METHOD" '$1 == "REQUIRED_IN_METHOD" && $2 == m { print $3 }')"
if [[ -z "$AUTH_METHOD" || -z "$CREDENTIAL_VAR" ]]; then
  echo "Error: could not determine the credential for the authentication method in $PLATFORM_CONFIG_FILE." >&2
  exit 1
fi

# --- Shared harness volume ---
# Every project container mounts its own subdirectory of one shared named
# volume at the agent harness's `projects/` directory, so the sessions its
# agents write survive a recreate and Memory can copy them (Durable Agent
# Session Record REQ-01). This script creates the volume when it is absent,
# just before it makes the project's subdirectory below, and Memory's
# platform-startup step (scripts/startup/start-memory.sh) does the same, so
# neither has to come first and project generation never waits on Memory.
# Only the check that `docker` is present runs here, like the platform
# configuration above, ahead of every prompt and every write.
HARNESS_VOLUME=vertair-harness
if ! command -v docker &> /dev/null; then
  echo "Error: this script creates the shared harness volume '$HARNESS_VOLUME' and the project's subdirectory of it with 'docker', but it was not found on PATH." >&2
  exit 1
fi

CONFIG_PROJECT_NAME=""
CONFIG_PROJECT_TYPE=""
CONFIG_PROJECT_STACK=""
CONFIG_REPOSITORY_URL=""

# Whether this run has a terminal to ask questions of. A --config run with
# no terminal (platform startup, a pipeline) must never block on a prompt,
# and must never read an EOF on stdin as an answer.
if [[ -t 0 ]]; then
  INTERACTIVE=true
else
  INTERACTIVE=false
fi

if [[ -n "$CONFIG_FILE" ]]; then
  # Validate before anything below can create the project folder or mutate
  # any service — this whole block runs ahead of every prompt and every
  # write. The Node validator is the single shared path used by both this
  # CLI entrypoint and the Initialization Agent's graph workflow
  # (setup/graphs/engine/lib/config/validate.js + catalog.js) — one
  # implementation of "what counts as valid," not two that could drift.
  if [[ ! -f "$CONFIG_FILE" ]]; then
    echo "Error: --config file not found: $CONFIG_FILE" >&2
    exit 1
  fi

  # An unmet dependency this path needs (jq, for the config-identity check
  # below) is reported as a clear diagnostic before any mutation, rather
  # than failing confusingly partway through.
  if ! command -v jq &> /dev/null; then
    echo "Error: --config requires 'jq' (used to record and check the project's configuration identity), but it was not found on PATH." >&2
    exit 1
  fi

  CONFIG_CLI="$REPO_ROOT/setup/graphs/engine/lib/config/cli.js"
  CONFIG_STDERR_FILE=$(mktemp)
  if ! CONFIG_OUTPUT=$(node "$CONFIG_CLI" "$CONFIG_FILE" 2>"$CONFIG_STDERR_FILE"); then
    cat "$CONFIG_STDERR_FILE" >&2
    rm -f "$CONFIG_STDERR_FILE"
    exit 1
  fi
  rm -f "$CONFIG_STDERR_FILE"

  while IFS='=' read -r config_key config_val; do
    case "$config_key" in
      PROJECT_NAME) CONFIG_PROJECT_NAME="$config_val" ;;
      PROJECT_TYPE) CONFIG_PROJECT_TYPE="$config_val" ;;
      PROJECT_STACK) CONFIG_PROJECT_STACK="$config_val" ;;
      REPOSITORY_URL) CONFIG_REPOSITORY_URL="$config_val" ;;
    esac
  done <<< "$CONFIG_OUTPUT"

  if [[ -z "$CONFIG_PROJECT_NAME" || -z "$CONFIG_PROJECT_TYPE" || -z "$CONFIG_PROJECT_STACK" ]]; then
    echo "Error: config validation did not produce the expected project decisions." >&2
    exit 1
  fi

  # A legacy --deployment/--desktop-framework value that matches the
  # config is accepted; a conflicting one is rejected before any mutation.
  # There is nothing else to reconcile here for these three decisions —
  # DEPLOYMENT is otherwise only ever set by --deployment above or by the
  # interactive prompt below, never by an environment variable, so there
  # is no separate "environment variable override" path to guard against.
  if [[ -n "$DEPLOYMENT" && "$DEPLOYMENT" != "$CONFIG_PROJECT_TYPE" ]]; then
    echo "Error: --deployment \"$DEPLOYMENT\" conflicts with project.type \"$CONFIG_PROJECT_TYPE\" in $CONFIG_FILE." >&2
    exit 1
  fi
  if [[ -n "$DESKTOP_FRAMEWORK" && "$CONFIG_PROJECT_TYPE" != "desktop" ]]; then
    echo "Error: --desktop-framework \"$DESKTOP_FRAMEWORK\" conflicts with project.type \"$CONFIG_PROJECT_TYPE\" in $CONFIG_FILE (desktop-framework only applies to a desktop target)." >&2
    exit 1
  fi

  # Bind the validated decisions in place of the interactive/--deployment
  # inputs below — no prompt for these three inputs when a valid config is
  # supplied.
  PROJECT_NAME="$CONFIG_PROJECT_NAME"
  DEPLOYMENT="$CONFIG_PROJECT_TYPE"
fi

# --- Git identity ---
# Setup commits the project's files in src/ once a GitHub remote is set.
# Without an author and a committer that commit fails with git's own
# message, after every question has been answered and the files written,
# so the identity is checked here, ahead of every prompt and every write.
# Whether a commit will happen is known this early only for a --config run
# with no "repository" object and no terminal: that run never sets a remote
# and so never commits, and skips the check. Every other run may commit,
# and is checked. `git var` reads the identity the way `git commit` does,
# from the configuration and from the GIT_AUTHOR_*/GIT_COMMITTER_*
# variables. It runs from / so a repository the caller happens to stand in
# does not lend it an identity src/ will not have. The script sets no
# identity of its own.
if [[ -n "$CONFIG_FILE" && -z "$CONFIG_REPOSITORY_URL" && "$INTERACTIVE" != "true" ]]; then
  WILL_COMMIT=false
else
  WILL_COMMIT=true
fi
if [[ "$WILL_COMMIT" == "true" ]]; then
  if ! command -v git &> /dev/null; then
    echo "Error: this script initialises the project's repository with 'git', but it was not found on PATH." >&2
    exit 1
  fi
  if ! git -C / var GIT_AUTHOR_IDENT > /dev/null 2>&1 || ! git -C / var GIT_COMMITTER_IDENT > /dev/null 2>&1; then
    echo "Error: git has no author or committer identity on this host." >&2
    echo "Setup commits the new project's files in its repository, and git refuses a commit without a name and an email." >&2
    echo "Nothing has been created. Set an identity, then re-run this script:" >&2
    echo "  git config --global user.name \"Your Name\"" >&2
    echo "  git config --global user.email \"you@example.com\"" >&2
    exit 1
  fi
fi

if [[ -z "$DEPLOYMENT" ]]; then
  read -rp "Deployment target (web/mobile/desktop/extension/mcp/other): " DEPLOYMENT
fi
if [[ "$DEPLOYMENT" == "desktop" && -z "$DESKTOP_FRAMEWORK" ]]; then
  read -rp "Desktop framework (tauri/electron): " DESKTOP_FRAMEWORK
fi
if [[ "$DEPLOYMENT" == "desktop" && "$DESKTOP_FRAMEWORK" != "tauri" && "$DESKTOP_FRAMEWORK" != "electron" ]]; then
  echo "Error: desktop framework must be 'tauri' or 'electron'." >&2
  exit 2
fi

# --- Load credentials ---
# An environment file is data, not a script. Executing one expands a $, a
# backtick or a $(...) in any value — and one of these values is a
# password somebody invented. So each variable this script uses is read
# out of the file literally, and a value already in the environment wins,
# which is how a caller that has read the file itself hands them over.
#
# This is the whole list: adding a use of a new variable from $HQ_ENV
# means adding it here.
read_env_value() {
  local file="$1" name="$2" line value
  [[ -f "$file" ]] || return 1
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

for env_var in "$CREDENTIAL_VAR" GH_TOKEN JIRA_URL JIRA_EMAIL JIRA_TOKEN HQ_URL JENKINS_GITHUB_USER; do
  if [[ -z "${!env_var:-}" ]]; then
    printf -v "$env_var" '%s' "$(read_env_value "$HQ_ENV" "$env_var" || true)"
  fi
done
unset env_var

if [[ "$CONNECT_JIRA" == "true" ]]; then
  : "${JIRA_URL:?JIRA_URL is not set. Check $HQ_ENV}"
  : "${JIRA_EMAIL:?JIRA_EMAIL is not set. Check $HQ_ENV}"
  : "${JIRA_TOKEN:?JIRA_TOKEN is not set. Check $HQ_ENV}"
  : "${HQ_URL:?HQ_URL is not set. Check $HQ_ENV (e.g. http://1.2.3.4:9000)}"

  # Ensure all Jira custom fields exist and IDs are written to the platform
  # .env, where scripts/startup/derive-env.sh reads them
  # (canonical-delivery-state.md REQ-10). BOTH provisioning scripts run:
  # create-release-fields.sh's five ids are as much a part of
  # JIRA_FIELD_ID_VARS as the nine story-schema ones, and connect_jira
  # refuses until all fourteen are set. Both are idempotent — they skip a
  # field that already exists — so running them here also picks up any
  # field a later version of either script adds.
  echo "Checking Jira custom fields..."
  HQ_ENV="$HQ_ENV" bash "$SCRIPT_DIR/create-jira-fields.sh"
  HQ_ENV="$HQ_ENV" bash "$SCRIPT_DIR/create-release-fields.sh"
  echo ""
fi

# Register the Jira webhook if not already present.
#
# BUGFIXES.md BF-02: this used to be ensure_webhook(), a bash function that
# built a Jira REST URL, POSTed to it with curl, and parsed the JSON
# response — a shell script speaking the Jira REST API, which BF-02 holds
# is itself the defect (point 1: "repointing its two wrong strings would
# leave that defect standing"). Registration now happens inside the core
# service's own Python Jira integration, beside workitems/jira_interpret.py
# (whose docstring already claims Jira protocol handling "lives entirely
# here ... never in ScrumMaster or any other Streams client") — the
# workitems.management.commands.ensure_jira_webhook management command.
#
# This script's remaining role here is exactly point 5's provisioning
# exception: gather the platform .env's JIRA_URL/JIRA_EMAIL/JIRA_TOKEN (and
# HQ_URL) and hand them to the service for the life of one call, never
# constructing the Jira URL or parsing Jira's response itself. Values go in
# via an env-file `docker exec --env-file` reads, not the command line —
# an argument sits in the host process table for as long as the call
# lasts; a file scripts/startup/create-admin.sh already uses this same
# pattern for VERTAIR_ADMIN_* — so a credential is never readable there.
# WEBHOOK_SECRET is deliberately NOT gathered or passed here: it is the
# core service's own credential (workitems/views.py already authenticates
# incoming webhooks against it), read from that service's own environment,
# not handed over by this script.
if [[ "$CONNECT_JIRA" == "true" ]]; then
  API="$JIRA_URL/rest/api/3"
  AUTH="$JIRA_EMAIL:$JIRA_TOKEN"

  echo "Checking Jira webhook..."
  webhook_env_file="$(mktemp)"
  trap 'rm -f "$webhook_env_file"' EXIT
  chmod 600 "$webhook_env_file"
  {
    printf 'JIRA_URL=%s\n' "$JIRA_URL"
    printf 'JIRA_EMAIL=%s\n' "$JIRA_EMAIL"
    printf 'JIRA_TOKEN=%s\n' "$JIRA_TOKEN"
    printf 'HQ_URL=%s\n' "$HQ_URL"
  } > "$webhook_env_file"

  if ! docker exec --env-file "$webhook_env_file" core-api python manage.py ensure_jira_webhook; then
    echo "  Warning: webhook registration did not complete — see the command's own output above."
    echo "  Register manually in Jira Settings → System → Webhooks:"
    echo "    URL:    ${HQ_URL}/webhooks/jira?secret=<services/core/.env's WEBHOOK_SECRET>"
    # Every entry in ensure_jira_webhook.py's WEBHOOK_EVENTS, which
    # canonical-delivery-state.md REQ-09/REQ-11 extended with
    # comment_created and issuelink_created: a registration missing
    # either leaves `core` blind to a Jira comment or a Blocks link.
    # services/core/tests/test_ensure_jira_webhook_command.py asserts
    # this line against that list, so the two cannot drift.
    echo "    Events: jira:issue_created, jira:issue_updated, comment_created, issuelink_created"
    echo "  Note: Jira Cloud requires HTTPS. Point a domain at this server and set HQ_URL accordingly."
  fi

  rm -f "$webhook_env_file"
  trap - EXIT
  echo ""
fi

# --- Helpers ---

jira_get() {
  curl -s -u "$AUTH" -H "Accept: application/json" "$API$1"
}

jira_post() {
  local path="$1" body="$2"
  curl -s -u "$AUTH" \
    -H "Content-Type: application/json" \
    -H "Accept: application/json" \
    -X POST "$API$path" \
    -d "$body"
}

# Derive a Jira project key from a project name.
# "hello-world" -> "HW", "my-app" -> "MA", "shop" -> "SHOP"
derive_key() {
  local name="$1"
  local key
  # Take first letter of each hyphen/underscore-separated word, uppercase.
  # `grep -oE` emits one match per line, so a name with 3+ matching words
  # (e.g. "hello-world-desktop") leaves embedded newlines that `tr -d '_-'`
  # doesn't touch — strip those in a second pass (not the same `tr -d '_-\n'`
  # set: GNU tr expands `\n` there too, which then reads as a `_` to newline
  # range and errors out) or the joined key fails the caller's own
  # `^[A-Z][A-Z0-9]{1,9}$` validation before anything gets created.
  key=$(echo "$name" | tr '[:lower:]' '[:upper:]' | grep -oE '(^|[-_])[A-Z]' | tr -d '_-' | tr -d '\n')
  if [[ ${#key} -lt 2 ]]; then
    # Fall back: first 4 chars of name, uppercase
    key=$(echo "$name" | tr '[:lower:]' '[:upper:]' | tr -d '_-' | cut -c1-4)
  fi
  echo "$key"
}

# Collect all JIRA_*_FIELD_ID values from the platform .env
get_field_ids() {
  grep -E '^JIRA_[A-Z_]+_FIELD_ID=customfield_' "$FIELD_ID_ENV" | cut -d= -f2
}

# Get all screen IDs associated with a Jira project
get_project_screen_ids() {
  local project_id="$1"

  # Step 1: issue type screen scheme for this project
  local scheme_id
  scheme_id=$(jira_get "/issuetypescreenscheme/project?projectId=$project_id" \
    | jq -r '.values[0].issueTypeScreenScheme.id')

  if [[ -z "$scheme_id" || "$scheme_id" == "null" ]]; then
    echo ""
    return
  fi

  # Step 2: screen scheme IDs from the issue type screen scheme
  local screen_scheme_ids
  screen_scheme_ids=$(jira_get "/issuetypescreenscheme/mapping?issueTypeScreenSchemeId=$scheme_id" \
    | jq -r '.values[].screenSchemeId' | sort -u)

  # Step 3: screen IDs from each screen scheme
  local all_screen_ids=""
  while IFS= read -r ss_id; do
    local ids
    ids=$(jira_get "/screenscheme?id=$ss_id" \
      | jq -r '.values[].screens | to_entries[] | .value | tostring' 2>/dev/null || true)
    all_screen_ids="${all_screen_ids} ${ids}"
  done <<< "$screen_scheme_ids"

  echo "$all_screen_ids" | tr ' ' '\n' | sort -u | grep -v '^$'
}

# Add a field to a screen (first tab), silently ignoring "already exists" errors
add_field_to_screen() {
  local screen_id="$1" field_id="$2"

  local tab_id
  tab_id=$(jira_get "/screens/$screen_id/tabs" | jq -r '.[0].id')
  if [[ -z "$tab_id" || "$tab_id" == "null" ]]; then return; fi

  local response
  response=$(jira_post "/screens/$screen_id/tabs/$tab_id/fields" "{\"fieldId\": \"$field_id\"}")

  # Ignore "field already on screen" errors
  if echo "$response" | jq -e '.errors' > /dev/null 2>&1; then
    local msg
    msg=$(echo "$response" | jq -r '.errors | to_entries[0].value // empty')
    if [[ "$msg" != *"already"* ]]; then
      echo "    Warning: $msg"
    fi
  fi
}

# --- Workflow setup ---
WORKFLOW_NAME="Vertair Kanban"
STATUS_BACKLOG=""
STATUS_SHOVEL_READY=""
STATUS_IN_PROGRESS=""
STATUS_IN_REVIEW=""
STATUS_DONE=""
STATUS_ABANDONED=""

# Ensure the 6 workflow statuses exist globally; populate STATUS_* vars
ensure_workflow_statuses() {
  local search
  search=$(jira_get "/statuses/search")

  STATUS_BACKLOG=$(     echo "$search" | jq -r '.values[] | select(.name=="Backlog")       | .id')
  STATUS_SHOVEL_READY=$(echo "$search" | jq -r '.values[] | select(.name=="Shovel Ready")  | .id')
  STATUS_IN_PROGRESS=$( echo "$search" | jq -r '.values[] | select(.name=="In Progress")   | .id')
  STATUS_IN_REVIEW=$(   echo "$search" | jq -r '.values[] | select(.name=="In Review")     | .id')
  STATUS_DONE=$(        echo "$search" | jq -r '.values[] | select(.name=="Done")          | .id')
  STATUS_ABANDONED=$(   echo "$search" | jq -r '.values[] | select(.name=="Abandoned")     | .id')

  # Create any missing statuses
  local to_create='[]'
  [[ -z "$STATUS_SHOVEL_READY" ]] && to_create=$(echo "$to_create" | jq '. + [{"name":"Shovel Ready","statusCategory":"IN_PROGRESS"}]')
  [[ -z "$STATUS_IN_REVIEW"    ]] && to_create=$(echo "$to_create" | jq '. + [{"name":"In Review","statusCategory":"IN_PROGRESS"}]')
  [[ -z "$STATUS_ABANDONED"    ]] && to_create=$(echo "$to_create" | jq '. + [{"name":"Abandoned","statusCategory":"DONE"}]')

  if [[ "$to_create" != "[]" ]]; then
    local created
    created=$(jira_post "/statuses" "$to_create")
    [[ -z "$STATUS_SHOVEL_READY" ]] && STATUS_SHOVEL_READY=$(echo "$created" | jq -r '.[] | select(.name=="Shovel Ready") | .id')
    [[ -z "$STATUS_IN_REVIEW"    ]] && STATUS_IN_REVIEW=$(   echo "$created" | jq -r '.[] | select(.name=="In Review")    | .id')
    [[ -z "$STATUS_ABANDONED"    ]] && STATUS_ABANDONED=$(   echo "$created" | jq -r '.[] | select(.name=="Abandoned")    | .id')
    echo "    Created missing statuses."
  fi
}

# Create the Vertair Kanban workflow if it doesn't already exist.
# Uses POST /workflow (singular) which is the classic workflow creation endpoint.
# Response contains entityId (not id) on success.
ensure_vertair_workflow() {
  local response
  response=$(jira_post "/workflow" "$(jq -n \
    --arg name "$WORKFLOW_NAME" \
    --arg bs "$STATUS_BACKLOG" \
    --arg sr "$STATUS_SHOVEL_READY" \
    --arg ip "$STATUS_IN_PROGRESS" \
    --arg ir "$STATUS_IN_REVIEW" \
    --arg dn "$STATUS_DONE" \
    --arg ab "$STATUS_ABANDONED" \
    '{
      name: $name,
      description: "Vertair: Backlog → Shovel Ready → In Progress → In Review → Done (or Abandoned)",
      statuses: [{id:$bs},{id:$sr},{id:$ip},{id:$ir},{id:$dn},{id:$ab}],
      transitions: [
        {name:"Create",       to:$bs, type:"initial", from:[]},
        {name:"Backlog",      to:$bs, type:"global",  from:[]},
        {name:"Shovel Ready", to:$sr, type:"global",  from:[]},
        {name:"Start",        to:$ip, type:"global",  from:[]},
        {name:"In Review",    to:$ir, type:"global",  from:[]},
        {name:"Abandon",      to:$ab, type:"global",  from:[]},
        {name:"Done",         to:$dn, type:"directed", from:[$bs,$sr,$ip,$ir]}
      ]
    }')")

  if echo "$response" | jq -e '.errorMessages' > /dev/null 2>&1; then
    local msg
    msg=$(echo "$response" | jq -r '.errorMessages[0] // empty')
    if [[ "$msg" == *"already"* || "$msg" == *"exist"* || "$msg" == *"in use"* ]]; then
      echo "  Workflow '$WORKFLOW_NAME' already exists — skipping creation."
    else
      echo "  Warning: workflow creation failed: $msg"
      echo "  Configure workflow manually: Project Settings → Workflows."
      return 1
    fi
  else
    echo "  Created workflow '$WORKFLOW_NAME'."
  fi
}

# Assign the Vertair Kanban workflow to the project's workflow scheme.
# Active schemes require a draft → update → publish cycle.
# Any statuses in the old workflow missing from the new one are mapped to Backlog.
assign_workflow_to_project() {
  local scheme_id
  scheme_id=$(jira_get "/workflowscheme/project?projectId=$PROJECT_ID" \
    | jq -r '.values[0].workflowScheme.id // empty')

  if [[ -z "$scheme_id" ]]; then
    echo "  Warning: no workflow scheme found for project."
    return
  fi

  # Step 1: Create a draft of the active scheme
  local draft
  draft=$(jira_post "/workflowscheme/$scheme_id/createdraft" '{}')
  if echo "$draft" | jq -e '.errorMessages | select(. != null and length > 0)' > /dev/null 2>&1; then
    echo "  Warning: could not create workflow scheme draft: $(echo "$draft" | jq -r '.errorMessages[0]')"
    return
  fi

  # Step 2: Update the draft's default workflow
  local updated_draft response
  updated_draft=$(echo "$draft" | jq --arg wf "$WORKFLOW_NAME" '. + {defaultWorkflow: $wf}')
  response=$(curl -s -u "$AUTH" \
    -H "Content-Type: application/json" \
    -H "Accept: application/json" \
    -X PUT "$API/workflowscheme/$scheme_id/draft" \
    -d "$updated_draft")
  if echo "$response" | jq -e '.errorMessages | select(. != null and length > 0)' > /dev/null 2>&1; then
    echo "  Warning: could not update workflow scheme draft: $(echo "$response" | jq -r '.errorMessages[0]')"
    return
  fi

  # Step 3: Publish — first attempt with no status mappings
  local publish_result
  publish_result=$(curl -s -u "$AUTH" \
    -H "Content-Type: application/json" \
    -H "Accept: application/json" \
    -X POST "$API/workflowscheme/$scheme_id/draft/publish" \
    -d '{"statusMappings":[]}')

  # If there are missing status mappings, extract them from errors and retry
  if [[ -n "$publish_result" ]] && \
     echo "$publish_result" | jq -e '.errorMessages | select(. != null and length > 0)' > /dev/null 2>&1; then

    local mappings
    mappings=$(echo "$publish_result" | jq -r '.errorMessages[]' | \
      while IFS= read -r msg; do
        it=$(echo "$msg" | grep -oP 'Issue type with ID \K[0-9]+' || true)
        st=$(echo "$msg" | grep -oP 'statuses with IDs \K[0-9]+' || true)
        [[ -n "$it" && -n "$st" ]] && \
          echo "{\"issueTypeId\":\"$it\",\"statusId\":\"$st\",\"newStatusId\":\"$STATUS_BACKLOG\"}"
      done | jq -s '.')

    publish_result=$(curl -s -u "$AUTH" \
      -H "Content-Type: application/json" \
      -H "Accept: application/json" \
      -X POST "$API/workflowscheme/$scheme_id/draft/publish" \
      -d "{\"statusMappings\":$mappings}")
  fi

  if [[ -n "$publish_result" ]] && \
     echo "$publish_result" | jq -e '.errorMessages | select(. != null and length > 0)' > /dev/null 2>&1; then
    echo "  Warning: could not publish workflow: $(echo "$publish_result" | jq -r '.errorMessages[0]')"
    echo "  Configure workflow manually: Project Settings → Workflows."
  else
    echo "  Workflow scheme published → '$WORKFLOW_NAME'."
  fi
}

setup_project_workflow() {
  echo ""
  echo "Configuring project workflow..."
  ensure_workflow_statuses
  echo "    Backlog($STATUS_BACKLOG) → Shovel Ready($STATUS_SHOVEL_READY) → In Progress($STATUS_IN_PROGRESS) → In Review($STATUS_IN_REVIEW) → Done($STATUS_DONE); Abandoned($STATUS_ABANDONED) from any status"
  ensure_vertair_workflow && assign_workflow_to_project
}

# Applies setup/JenkinsConfig.md §7 to the new repository: dev, beta and
# prod protection, and the repository setting dev's auto-merge needs.
# Reads OWNER_REPO, GH_TOKEN, JENKINS_GITHUB_USER and HQ_ENV.
apply_branch_protection() {
  echo "  Applying branch protection (setup/JenkinsConfig.md §7)..."

  # Every call below builds a full JSON body via jq and sends it with
  # `gh api --input -`, rather than gh's -f/-F bracket-flag shorthand (which is
  # what setup/JenkinsConfig.md §7's own gh api example uses). Two reasons:
  #   1. `-f` (raw-field) always sends its value as a JSON string — "-f
  #      enforce_admins=true" puts the STRING "true" on the wire, not the
  #      boolean the API requires, and the same goes for every null/boolean/
  #      number field below. `-F` (typed field) would fix that, but:
  #   2. neither -f nor -F can express an explicit empty array. GitHub requires
  #      restrictions.teams to be present (an empty array when there's no team
  #      restriction) — the doc's own `restrictions[teams][]='[]'` doesn't do
  #      that, it appends the literal string "[]" as a team, which GitHub can't
  #      resolve and the whole protection call fails.
  # A jq-built body sidesteps both problems with real JSON types throughout.

  # dev: the PR build's context must pass, no bypassing. The context is the one
  # a PR build posts (continuous-integration/jenkins/pr-merge); strict: false,
  # because auto-merge never updates a PR's branch, so "up to date" would stall
  # the second of two queued PRs forever (§7 says why, in full).
  # required_pull_request_reviews/restrictions are explicitly null — not extra
  # rules, just satisfying the GitHub API's required top-level protection keys
  # for settings the doc doesn't require on this branch.
  DEV_PROTECTION=$(jq -n '{
    required_status_checks: {strict: false, contexts: ["continuous-integration/jenkins/pr-merge"]},
    required_pull_request_reviews: null,
    enforce_admins: true,
    restrictions: null
  }')
  GH_TOKEN="$GH_TOKEN" gh api "repos/$OWNER_REPO/branches/dev/protection" -X PUT \
    --input - <<< "$DEV_PROTECTION" > /dev/null 2>&1 \
    && echo "    dev: protected." \
    || echo "    Warning: could not protect 'dev' — configure manually per setup/JenkinsConfig.md §7."

  # The repository's "Allow auto-merge", without which `gh pr merge --auto`
  # is rejected outright. Only this one setting is sent: the merge methods
  # (merge commit, squash, rebase) keep the repository's values.
  AUTO_MERGE_SETTING=$(jq -n '{allow_auto_merge: true}')
  GH_TOKEN="$GH_TOKEN" gh api "repos/$OWNER_REPO" -X PATCH \
    --input - <<< "$AUTO_MERGE_SETTING" > /dev/null 2>&1 \
    && echo "    repository: auto-merge allowed." \
    || echo "    Warning: could not allow auto-merge — enable it manually per setup/JenkinsConfig.md §7."

  if [[ -z "${JENKINS_GITHUB_USER:-}" ]]; then
    echo "    Warning: JENKINS_GITHUB_USER not set in $HQ_ENV — skipping 'beta'/'prod'"
    echo "      merge-restriction protection (would otherwise lock out all pushers)."
    echo "      Set it to the GitHub username behind Jenkins' github-token credential,"
    echo "      then apply the beta/prod rules in setup/JenkinsConfig.md §7 manually."
  else
    # beta: no direct pushes — only Jenkins' github-token identity, fast-forward only.
    BETA_PROTECTION=$(jq -n --arg user "$JENKINS_GITHUB_USER" '{
      required_status_checks: null,
      required_pull_request_reviews: null,
      enforce_admins: false,
      required_linear_history: true,
      restrictions: {users: [$user], teams: [], apps: []}
    }')
    GH_TOKEN="$GH_TOKEN" gh api "repos/$OWNER_REPO/branches/beta/protection" -X PUT \
      --input - <<< "$BETA_PROTECTION" > /dev/null 2>&1 \
      && echo "    beta: protected." \
      || echo "    Warning: could not protect 'beta' — configure manually per setup/JenkinsConfig.md §7."

    # prod: PR-only, Jenkins' github-token identity is the sole merger, no bypassing.
    # required_status_checks stays null — §7 notes prod's check requirement is
    # "inherited" (the dev pipeline already validated this SHA before it reached
    # the frozen release PR) — but the key must still be present, since the
    # GitHub API requires all four top-level protection keys even when null.
    PROD_PROTECTION=$(jq -n --arg user "$JENKINS_GITHUB_USER" '{
      required_status_checks: null,
      required_pull_request_reviews: {required_approving_review_count: 0},
      enforce_admins: true,
      restrictions: {users: [$user], teams: [], apps: []}
    }')
    GH_TOKEN="$GH_TOKEN" gh api "repos/$OWNER_REPO/branches/prod/protection" -X PUT \
      --input - <<< "$PROD_PROTECTION" > /dev/null 2>&1 \
      && echo "    prod: protected." \
      || echo "    Warning: could not protect 'prod' — configure manually per setup/JenkinsConfig.md §7."
  fi
}

# --- Prompt for project name ---
echo ""
echo "Vertair — New Project Initialisation"
echo "====================================="
echo ""

if [[ -n "$CONFIG_FILE" ]]; then
  # Already validated and bound above — no prompt.
  PROJECT_NAME="$CONFIG_PROJECT_NAME"
else
  read -rp "Project name (lowercase, hyphens OK — e.g. hello-world): " PROJECT_NAME

  # Validate: lowercase letters, numbers, hyphens only
  if ! echo "$PROJECT_NAME" | grep -qE '^[a-z][a-z0-9-]+$'; then
    echo "Error: project name must start with a letter and contain only lowercase letters, numbers, and hyphens."
    exit 1
  fi
fi

PROJECT_KEY=""
if [[ "$CONNECT_JIRA" == "true" ]]; then
  # Suggest a Jira project key
  SUGGESTED_KEY=$(derive_key "$PROJECT_NAME")
  echo ""
  read -rp "Jira project key [$SUGGESTED_KEY]: " PROJECT_KEY
  PROJECT_KEY="${PROJECT_KEY:-$SUGGESTED_KEY}"
  PROJECT_KEY=$(echo "$PROJECT_KEY" | tr '[:lower:]' '[:upper:]')

  if ! echo "$PROJECT_KEY" | grep -qE '^[A-Z][A-Z0-9]{1,9}$'; then
    echo "Error: project key must be 2–10 uppercase letters/numbers."
    exit 1
  fi
fi

# GitHub remote — must be created by the human before running this script.
# A config carrying a "repository" object supplies it instead of the
# prompt; a --config run with no terminal and no configured URL leaves it
# blank (the same as answering the prompt blank) rather than blocking or
# reading an EOF as an answer.
GITHUB_URL=""
if [[ -n "$CONFIG_FILE" && -n "$CONFIG_REPOSITORY_URL" ]]; then
  GITHUB_URL="$CONFIG_REPOSITORY_URL"
  echo ""
  echo "  GitHub repository (from $CONFIG_FILE): $GITHUB_URL"
elif [[ -n "$CONFIG_FILE" && "$INTERACTIVE" != "true" ]]; then
  echo ""
  echo "  GitHub: no \"repository\" object in $CONFIG_FILE and no terminal to ask — skipping the remote."
  echo "  Add it manually later with: git -C <project>/src remote add origin <url>"
else
  echo ""
  echo "  GitHub: create the repository on GitHub first, then paste the HTTPS URL below."
  echo "  Leave blank to skip (you can add the remote manually later)."
  read -rp "GitHub repository HTTPS URL (e.g. https://github.com/org/repo.git): " GITHUB_URL
fi

# Fine-grained PAT for container git operations. Under --config it comes
# from the environment — GH_TOKEN, read out of $HQ_ENV above — so an
# unattended run has nothing to type. Without --config the prompt below is
# unchanged, and an exported GH_TOKEN is deliberately ignored there.
if [[ -n "$CONFIG_FILE" ]]; then
  GH_TOKEN="${GH_TOKEN:-}"
  if [[ -n "$GH_TOKEN" ]]; then
    echo "  GitHub PAT: read from $HQ_ENV."
  fi
else
  GH_TOKEN=""
fi

if [[ -n "$GITHUB_URL" && -z "$GH_TOKEN" ]]; then
  if [[ "$INTERACTIVE" == "true" ]]; then
    echo ""
    echo "  A fine-grained GitHub PAT is required for agents to push branches and open PRs."
    echo "  Generate one at: https://github.com/settings/tokens?type=beta"
    echo "  Repository access: this repo only"
    echo "  Required permissions: Contents (read/write), Pull requests (read/write), Commit statuses (read/write), Actions (read/write), Administration (read/write), Metadata (read)"
    read -rsp "GitHub fine-grained PAT (GH_TOKEN): " GH_TOKEN
    echo ""
  else
    echo ""
    echo "  GitHub PAT: GH_TOKEN is not set in $HQ_ENV and there is no terminal to ask —"
    echo "  the remote will be configured but nothing will be pushed."
  fi
fi

PROJECT_DIR="$PROJECTS_DIR/$PROJECT_NAME"

echo ""
echo "  Project name : $PROJECT_NAME"
echo "  Mode         : $([[ "$CONNECT_JIRA" == "true" ]] && echo "Jira ($PROJECT_KEY)" || echo "local (default — no Jira project or workflow will be created)")"
echo "  Local path   : $PROJECT_DIR"
[[ -n "$GITHUB_URL" ]] && echo "  GitHub       : $GITHUB_URL"
echo ""
if [[ -n "$CONFIG_FILE" && "$INTERACTIVE" != "true" ]]; then
  # Every decision this confirmation covers came from the configuration
  # and has already been validated, and there is no terminal to answer
  # from. Prompting here would read the EOF on stdin as "N" and abort a
  # run nobody declined.
  echo "Continue? [y/N] y   (no terminal — proceeding from $CONFIG_FILE)"
else
  read -rp "Continue? [y/N] " CONFIRM
  if [[ ! "$CONFIRM" =~ ^[Yy]$ ]]; then
    echo "Aborted."
    exit 0
  fi
fi

echo ""

# --- Check project folder ---
if [[ -d "$PROJECT_DIR" ]]; then
  echo "Warning: $PROJECT_DIR already exists — skipping folder creation."
else
  mkdir -p "$PROJECT_DIR/src"
  echo "Created: $PROJECT_DIR (with src/ subdirectory)"
fi

SRC_DIR="$PROJECT_DIR/src"

# --- The project container's agent user ---
# The UID and GID that own this project's checkout (./src, the container's
# /workspace). The project image creates its `vertair` user with exactly
# these (the build args below; `Docker Templates/Dockerfile-*.template`), so
# an agent can write, commit and clean in /workspace on any host, whatever
# user owns the checkout there. Read from the checkout itself, the same way
# scripts/startup/entrypoint.sh picks the user Vertair's own container runs
# as. GNU stat first; BSD stat (macOS) takes -f. The checkout exists by now
# unless the project folder predates this run; made here so it is never
# left for Docker to create, as root, at the first `up`. Read before
# anything is written into the checkout, so a refusal below leaves it as it
# was.
mkdir -p "$SRC_DIR"
AGENT_UID="$(stat -c %u "$SRC_DIR" 2>/dev/null || stat -f %u "$SRC_DIR")"
AGENT_GID="$(stat -c %g "$SRC_DIR" 2>/dev/null || stat -f %g "$SRC_DIR")"

# BF-063: a checkout owned by root would make the image create `vertair`
# with UID 0, which root already holds in every base image, so the build
# would fail later with the user tool's bare duplicate-UID error. Agents do
# not run as root, so refuse here, before any image build, naming the cause
# and the fix. The suggested owner is the one the librarian runs as (the
# owner of projects/, scripts/startup/derive-env.sh), else the user who ran
# this script (through sudo, if so), whichever is not root.
if [[ "$AGENT_UID" == "0" ]]; then
  FIX_OWNER="<user>:<group>"
  PROJECTS_UID="$(stat -c %u "$PROJECTS_DIR" 2>/dev/null || stat -f %u "$PROJECTS_DIR" 2>/dev/null || true)"
  PROJECTS_GID="$(stat -c %g "$PROJECTS_DIR" 2>/dev/null || stat -f %g "$PROJECTS_DIR" 2>/dev/null || true)"
  if [[ -n "$PROJECTS_UID" && "$PROJECTS_UID" != "0" ]]; then
    FIX_OWNER="$PROJECTS_UID:$PROJECTS_GID"
  elif [[ -n "${SUDO_UID:-}" && "${SUDO_UID}" != "0" ]]; then
    FIX_OWNER="$SUDO_UID:${SUDO_GID:-$SUDO_UID}"
  elif [[ "$(id -u)" != "0" ]]; then
    FIX_OWNER="$(id -u):$(id -g)"
  fi
  echo "Error: the project checkout $SRC_DIR is owned by $AGENT_UID:$AGENT_GID (root)." >&2
  echo "  The project image creates its agent user with the checkout owner's UID, and agents do not run as root:" >&2
  echo "  the image build would fail with a duplicate-UID error. Stopping before any image is built." >&2
  echo "  Fix: sudo chown -R $FIX_OWNER \"$SRC_DIR\", then re-run init-project." >&2
  exit 1
fi

# --- Config identity ---
# A normalized record of the configured decisions, written once, before any
# further mutation below. A retry with the same --config resumes
# idempotently (this file matches, and every step below is already
# idempotent — see the existing "already exists — skipping" checks). A
# retry with a changed name/type/stack against this same project folder is
# refused here, before touching anything else, rather than merging
# incompatible state.
if [[ -n "$CONFIG_FILE" ]]; then
  CONFIG_IDENTITY_FILE="$PROJECT_DIR/.vertair-config-identity.json"
  if [[ -f "$CONFIG_IDENTITY_FILE" ]]; then
    EXISTING_CONFIG_NAME=$(jq -r '.name' "$CONFIG_IDENTITY_FILE" 2>/dev/null || echo "")
    EXISTING_CONFIG_TYPE=$(jq -r '.type' "$CONFIG_IDENTITY_FILE" 2>/dev/null || echo "")
    EXISTING_CONFIG_STACK=$(jq -r '.stack' "$CONFIG_IDENTITY_FILE" 2>/dev/null || echo "")
    if [[ "$EXISTING_CONFIG_NAME" != "$PROJECT_NAME" || "$EXISTING_CONFIG_TYPE" != "$DEPLOYMENT" || "$EXISTING_CONFIG_STACK" != "$CONFIG_PROJECT_STACK" ]]; then
      echo "Error: $PROJECT_DIR was already initialised with a different configuration" >&2
      echo "  (existing: name=$EXISTING_CONFIG_NAME type=$EXISTING_CONFIG_TYPE stack=$EXISTING_CONFIG_STACK)." >&2
      echo "  Refusing to resume with different decisions (name=$PROJECT_NAME type=$DEPLOYMENT stack=$CONFIG_PROJECT_STACK)." >&2
      exit 1
    fi
    echo "Existing project configuration matches $CONFIG_FILE — resuming idempotently."
  else
    printf '{"schemaVersion":1,"name":"%s","type":"%s","stack":"%s"}\n' \
      "$PROJECT_NAME" "$DEPLOYMENT" "$CONFIG_PROJECT_STACK" > "$CONFIG_IDENTITY_FILE"
    echo "Recorded project configuration identity: $CONFIG_IDENTITY_FILE"
  fi
fi

# Install deployment-specific repository files before the initial commit.
INIT_REPO_ARGS=(--target "$SRC_DIR" --deployment "$DEPLOYMENT")
if [[ -n "$DESKTOP_FRAMEWORK" ]]; then
  INIT_REPO_ARGS+=(--desktop-framework "$DESKTOP_FRAMEWORK")
fi
bash "$SCRIPT_DIR/init-repo.sh" "${INIT_REPO_ARGS[@]}"

# --- The project's trees directory (Writer Working Trees REQ-13) ---
# Each writer's own repository lives in /trees/<thread id>, a bind mount of
# this directory beside src. Created on every run, so a project set up before
# trees existed gets it, and left owned by whoever owns src, so the agent
# user can write in it. Never made by Docker, as root, at the first `up`.
TREES_DIR="$PROJECT_DIR/trees"
mkdir -p "$TREES_DIR"
if [[ "$(stat -c %u "$TREES_DIR" 2>/dev/null || stat -f %u "$TREES_DIR")" != "$AGENT_UID" \
   || "$(stat -c %g "$TREES_DIR" 2>/dev/null || stat -f %g "$TREES_DIR")" != "$AGENT_GID" ]]; then
  if ! chown "$AGENT_UID:$AGENT_GID" "$TREES_DIR"; then
    echo "Error: could not give $TREES_DIR to $AGENT_UID:$AGENT_GID, the owner of $SRC_DIR." >&2
    exit 1
  fi
fi

# --- This project's subdirectory of the shared harness volume ---
# Created whether or not docker-compose.yml already exists, so a volume
# deleted and re-created empty gets it back on a re-run. Docker refuses to
# start a container whose volume subpath is missing, and with a subpath
# mount it is this directory, not the image, that carries the ownership of
# what the harness writes: the agent user's UID and GID above, which the
# project image creates its `vertair` user with (REQ-01).
#
# The volume is created first when it is absent; `docker volume create`
# leaves an existing one, and what it holds, as it is. The subdirectory is
# made with redis:7-alpine, the image Vertair's own Redis runs
# (services/redis/), so it is present on every install and Memory need not
# have run.
if ! docker volume create "$HARNESS_VOLUME" > /dev/null; then
  echo "Error: could not create the shared harness volume '$HARNESS_VOLUME' with 'docker volume create'. Check that the Docker daemon is running and this user may use it, then re-run this script." >&2
  exit 1
fi
if ! docker run --rm --user 0:0 --entrypoint sh -v "$HARNESS_VOLUME:/harness" redis:7-alpine \
    -c "mkdir -p \"/harness/\$1\" && chown $AGENT_UID:$AGENT_GID \"/harness/\$1\"" sh "$PROJECT_NAME" > /dev/null; then
  echo "Error: could not create $PROJECT_NAME's subdirectory of the shared harness volume '$HARNESS_VOLUME' (with the image redis:7-alpine)." >&2
  exit 1
fi
echo "Harness volume: $HARNESS_VOLUME/$PROJECT_NAME (owned by $AGENT_UID:$AGENT_GID)"

# --- Generate project files ---
if [[ ! -f "$PROJECT_DIR/docker-compose.yml" ]]; then
  cat > "$PROJECT_DIR/docker-compose.yml" <<COMPOSE
services:
  dev:
    build:
      context: .
      # The UID and GID that own ./src on this host, read by
      # scripts/init-project.sh: the image's agent user runs as them.
      args:
        VERTAIR_UID: "${AGENT_UID}"
        VERTAIR_GID: "${AGENT_GID}"
    container_name: ${PROJECT_NAME}-dev
    stdin_open: true
    tty: true
    env_file: .env
    volumes:
      - ./src:/workspace
      # Each writer's own repository, /trees/<thread id>, beside src.
      - ./trees:/trees
      - ../../setup:/agent-docs:ro
      # The project agents' memory credentials, one file per agent id.
      - ../../services/memory/credentials:/run/secrets/memory:ro
      # The agent harness's session folder, and nothing else of its
      # configuration: this project's subdirectory of the shared harness
      # volume, which Memory copies every session from.
      - type: volume
        source: harness
        target: /home/vertair/.claude/projects
        volume:
          subpath: ${PROJECT_NAME}
    command: sh -c "gh auth setup-git && tail -f /dev/null"
    restart: unless-stopped
    networks:
      - vertair

networks:
  vertair:
    external: true

volumes:
  harness:
    external: true
    name: ${HARNESS_VOLUME}
COMPOSE
  echo "Created: $PROJECT_DIR/docker-compose.yml"
fi

# A compose file written before trees existed has no /trees mount. Add that one
# line, after the src mount and with its indentation, when it is missing, and
# change nothing else in the file, which an operator may have edited. A file
# that already mounts /trees, or has no src mount to anchor on, is left alone.
# Only a list item counts as a mount: a line whose first character after spaces
# is `-`. A comment after the mount is allowed; a commented-out line is not one.
if ! grep -Eq '^[[:space:]]*-[[:space:]]+["'"'"']?[^#"'"'"']+:/trees(:[A-Za-z,]+)?["'"'"']?[[:space:]]*(#.*)?$' "$PROJECT_DIR/docker-compose.yml"; then
  if grep -Eq '^[[:space:]]*-[[:space:]]+["'"'"']?\./src:/workspace' "$PROJECT_DIR/docker-compose.yml"; then
    trees_tmp="$(mktemp "$PROJECT_DIR/.docker-compose.yml.XXXXXX")"
    awk '
      { print }
      !done && /^[[:space:]]*-[[:space:]]+["'"'"']?\.\/src:\/workspace/ {
        match($0, /^[[:space:]]*/)
        print substr($0, 1, RLENGTH) "- ./trees:/trees"
        done = 1
      }
    ' "$PROJECT_DIR/docker-compose.yml" > "$trees_tmp"
    cat "$trees_tmp" > "$PROJECT_DIR/docker-compose.yml"
    rm -f "$trees_tmp"
    echo "Updated: $PROJECT_DIR/docker-compose.yml (added the /trees mount; recreate the container to apply it)"
  else
    echo "  ** $PROJECT_DIR/docker-compose.yml has no ./src:/workspace mount to add /trees after;" >&2
    echo "     add '- ./trees:/trees' to the dev service's volumes by hand." >&2
  fi
fi

# --- The project's own container engine (Pull Request Verification REQ-08, REQ-10) ---
# Its entries are those of Docker Templates/docker-compose.template. This adds
# the ones a compose file lacks, and changes nothing else in the file, which an
# operator may have edited. With no engine, a verifier reports what needs one as
# `unverifiable`, so a host that cannot take it is a warning here, not an error.
COMPOSE_FILE="$PROJECT_DIR/docker-compose.yml"
COMPOSE_TEMPLATE="$REPO_ROOT/Docker Templates/docker-compose.template"

# Prints the compose file with the entries it lacks, on the loop device $1.
# Exits 3, with the reason, when an entry has no place it can safely go.
compose_with_engine() {
  awk -v device="/dev/loop$1" '
    function indent(line) { match(line, /^[ \t]*/); return RLENGTH }
    function content(line) { return line !~ /^[[:space:]]*(#.*)?$/ }
    function give_up(why) { print why > "/dev/stderr"; failed = 1; exit 3 }
    # The last line of the block that `from` opens and whose own lines are
    # indented by more than `width`. Blank lines and comments after it are not in it.
    function block_end(from, width,    i, last) {
      last = from
      for (i = from + 1; i <= n; i++) {
        if (!content(file[i])) continue
        if (indent(file[i]) <= width) break
        last = i
      }
      return last
    }
    # The line in (from, to] that holds `key` at the indentation `width`, or 0.
    function find(key, from, to, width,    i, line) {
      for (i = from; i <= to; i++) {
        if (!content(file[i]) || indent(file[i]) != width) continue
        line = substr(file[i], width + 1)
        gsub(/^["\047]/, "", line)
        if (index(line, key) == 1 && substr(line, length(key) + 1) ~ /^["\047]?[[:space:]]*:([[:space:]]|$)/) return i
      }
      return 0
    }
    function opens(i) { return file[i] ~ /:[[:space:]]*(#.*)?$/ }
    function add(after, text) { extra[after] = extra[after] text "\n" }
    # An entry of the template, moved to the indentation `width`.
    function entry(section, key, width,    lines, count, i, out) {
      count = split(entries[section, key], lines, "\n")
      for (i = 1; i < count; i++) out = out (i > 1 ? "\n" : "") sprintf("%" width "s", "") substr(lines[i], 3)
      return out
    }
    function section_entry(section, key,    at, end, first, width) {
      at = find(section, 1, n, 0)
      if (!at) {
        if (!(section in fresh)) { order[++sections] = section; fresh[section] = "" }
        fresh[section] = fresh[section] entry(section, key, 2) "\n"
        return
      }
      if (!opens(at)) give_up("its `" section "` section is written on one line")
      end = block_end(at, 0)
      width = 2
      for (first = at + 1; first <= end; first++) if (content(file[first])) { width = indent(file[first]); break }
      if (!find(key, at + 1, end, width)) add(end, (section == "services" ? "\n" : "") entry(section, key, width))
    }

    # The template: its entries named engine..., without the blank line after each.
    FNR == NR {
      if ($0 ~ /^[a-z]+:/) { section = $0; sub(/:.*/, "", section); key = "" }
      else if (section != "" && $0 ~ /^  engine[a-z-]*:/) { key = $1; sub(/:.*/, "", key) }
      else if (key != "" && (!content($0) ? $0 !~ /^    / : indent($0) <= 2)) key = ""
      if (key != "" && $0 !~ /^[a-z]/) { gsub(/\/dev\/loop[0-9]+/, device); entries[section, key] = entries[section, key] $0 "\n" }
      next
    }
    { file[++n] = $0 }

    END {
      if (failed) exit 3
      services = find("services", 1, n, 0)
      if (!services) give_up("it has no `services` section")
      services_end = block_end(services, 0)
      for (i = services + 1; i <= services_end; i++) if (content(file[i])) { service_width = indent(file[i]); break }
      dev = find("dev", services + 1, services_end, service_width)
      if (!dev) give_up("it has no `dev` service")
      dev_end = block_end(dev, service_width)
      for (i = dev + 1; i <= dev_end; i++) if (content(file[i])) { width = indent(file[i]); break }

      mounted = 0; trees = 0
      for (i = dev + 1; i <= dev_end; i++) {
        if (!content(file[i])) continue
        if (file[i] ~ /engine-certs:\/engine-certs/) mounted = 1
        if (file[i] ~ /^[[:space:]]*-[[:space:]]+["\047]?[^#"\047]+:\/trees(:[A-Za-z,]+)?["\047]?[[:space:]]*(#.*)?$/) trees = i
      }
      if (!mounted) {
        if (!trees) give_up("its `dev` service has no /trees mount in the short form to put the certificate mount after")
        add(trees, sprintf("%" indent(file[trees]) "s", "") "- engine-certs:/engine-certs:ro")
      }

      networks = find("networks", dev + 1, dev_end, width)
      if (!networks) {
        if (find("network_mode", dev + 1, dev_end, width)) give_up("its `dev` service has a `network_mode`")
        pad = sprintf("%" width "s", "")
        add(dev_end, pad "networks:\n" pad "  - default\n" pad "  - engine")
      } else {
        joined = 0; item = 0
        for (i = networks + 1; i <= dev_end; i++) {
          if (!content(file[i])) continue
          if (file[i] !~ /^[[:space:]]*-[[:space:]]/ || indent(file[i]) < width) break
          item = i
          if (file[i] ~ /^[[:space:]]*-[[:space:]]+["\047]?engine["\047]?[[:space:]]*(#.*)?$/) joined = 1
        }
        if (!item || !opens(networks)) give_up("the `networks` of its `dev` service are not a list with one line for each")
        if (!joined) add(item, sprintf("%" indent(file[item]) "s", "") "- engine")
      }

      section_entry("services", "engine-disk")
      section_entry("services", "engine")
      section_entry("networks", "engine")
      section_entry("volumes", "engine-data")
      section_entry("volumes", "engine-certs")
      for (i = 1; i <= n; i++) { print file[i]; if (i in extra) printf "%s", extra[i] }
      for (i = 1; i <= sections; i++) printf "\n%s:\n%s", order[i], fresh[order[i]]
    }
  ' "$COMPOSE_TEMPLATE" "$COMPOSE_FILE"
}

# Whether every user and group number the engine uses, 300000 to 365536, is
# free on this host. Read through Docker, whose host is the one that counts.
engine_numbers_free() {
  local files
  files="$(docker run --rm --network none --cap-drop ALL --user 65534:65534 --entrypoint sh -v /etc:/host-etc:ro redis:7-alpine \
    -c 'cd /host-etc && sed "s/^/id:/" passwd group && for file in subuid subgid; do [ ! -e "$file" ] || sed "s/^/range:/" "$file"; done')" || return 1
  [[ -n "$files" ]] || return 1
  awk -F: '
    $1 == "id" && $4 >= 300000 && $4 <= 365536 { taken = 1 }
    $1 == "range" && $3 <= 365536 && $3 + $4 > 300000 { taken = 1 }
    END { exit taken }
  ' <<< "$files"
}

# The number of a loop device that nothing uses and no other project names.
engine_free_loop() {
  local blocks="${VERTAIR_SYS_BLOCK_DIR:-/sys/block}" most n
  most="$(cat /sys/module/loop/parameters/max_loop 2>/dev/null || echo 8)"
  (( most >= 8 )) || most=8
  for n in 7 6 5 4 3 2 1 0 $(seq 8 $((most - 1))); do
    [[ -d "$blocks/loop$n" && ! -e "$blocks/loop$n/loop/backing_file" ]] || continue
    if ! grep -Eqs "/dev/loop$n([^0-9]|\$)" "$PROJECTS_DIR"/*/docker-compose.yml; then echo "$n"; return 0; fi
  done
  return 1
}

engine_missing() {
  echo "  ** The container engine of this project was not added to $COMPOSE_FILE:" >&2
  printf '     %s\n' "$@" "Until it is added, a verifier reports what needs a running image as \`unverifiable\`." >&2
}

add_engine() {
  local loop why wanted
  loop="$(sed -nE '/^[[:space:]]*#/d; s|.*/dev/loop([0-9]+).*|\1|p' "$COMPOSE_FILE" | head -n 1)"
  wanted="$(mktemp "$PROJECT_DIR/.docker-compose.yml.XXXXXX")"
  if ! why="$(compose_with_engine "${loop:-7}" 2>&1 > "$wanted")"; then
    engine_missing "${why:-the file could not be read}." \
      "Add by hand what it lacks of $COMPOSE_TEMPLATE:" \
      "the services engine-disk and engine, the network engine, the volumes engine-data and engine-certs," \
      "and, in the dev service, the engine-certs mount and the engine network."
  elif cmp -s "$wanted" <(awk 1 "$COMPOSE_FILE"); then
    mkdir -p "$PROJECT_DIR/engine-disk"
  elif ! engine_numbers_free; then
    engine_missing "it could not be confirmed that this host uses no user or group number from 300000 to 365536," \
      "in /etc/passwd, /etc/group, /etc/subuid and /etc/subgid. The engine runs with these numbers." \
      "Free them, then run this script again."
  elif [[ -z "$loop" ]] && ! loop="$(engine_free_loop)"; then
    engine_missing "this host has no free loop device, which the engine's disk needs. Load the module, now and at each start," \
      "or raise its max_loop option, then run this script again:" \
      "  sudo modprobe loop && echo loop | sudo tee /etc/modules-load.d/loop.conf"
  elif [[ ! -e "$PROJECT_DIR/engine-disk/engine.img" ]] \
    && ! df -Pk "$PROJECT_DIR" | awk 'NR == 2 && $4 >= 7340032 { enough = 1 } END { exit !enough }'; then
    engine_missing "its disk takes 6 GB, and $PROJECT_DIR has less than 7 GB free. Make room, then run this script again."
  else
    mkdir -p "$PROJECT_DIR/engine-disk"
    compose_with_engine "$loop" > "$wanted"
    cat "$wanted" > "$COMPOSE_FILE"
    echo "Updated: $COMPOSE_FILE (added the project's container engine, on /dev/loop$loop; \`docker compose up -d --build\` in $PROJECT_DIR applies it, and is needed again after each restart of this host)"
    echo "  If this host has a public address, name it in ENGINE_BLOCK_ALSO there: otherwise the containers a verifier starts can reach the host's open ports on it."
  fi
  rm -f "$wanted"
}
add_engine

# The image a project is built from needs the user of its verifiers' sessions
# (Pull Request Verification REQ-11). The build file was copied from a template
# by hand, so it is not edited: the template's own lines are printed when they
# are missing. A build file with no `vertair` user runs no runtime.
if [[ -f "$PROJECT_DIR/Dockerfile" ]] \
  && grep -Eq '^[[:space:]]*USER[[:space:]]+vertair' "$PROJECT_DIR/Dockerfile" \
  && ! grep -Eq '^[^#]*/etc/sudoers\.d/verifier' "$PROJECT_DIR/Dockerfile"; then
  verifier_template="Dockerfile-node.template"
  if grep -Eq '^[^#]*rustup' "$PROJECT_DIR/Dockerfile"; then verifier_template="Dockerfile-tauri.template"; fi
  {
    echo "  ** $PROJECT_DIR/Dockerfile lacks the user \`verifier\`. Every verifier of this project fails"
    echo "     with verifier_user_unavailable until you add these lines before the last \`USER vertair\`,"
    echo "     build the image again and recreate the container:"
    echo ""
    sed -n "/^# The user of a verifier's session/,/^\$/p" "$REPO_ROOT/Docker Templates/$verifier_template"
  } >&2
fi

# The same for the browser and the engine's client (REQ-08).
if [[ -f "$PROJECT_DIR/Dockerfile" ]] \
  && grep -Eq '^[[:space:]]*USER[[:space:]]+vertair' "$PROJECT_DIR/Dockerfile" \
  && ! { grep -Eq '^[^#]*playwright-core' "$PROJECT_DIR/Dockerfile" && grep -Eq '^[^#]*/usr/local/bin/docker' "$PROJECT_DIR/Dockerfile"; }; then
  {
    echo "  ** $PROJECT_DIR/Dockerfile lacks the browser and the container engine's client. A verifier of this"
    echo "     project reports what needs either as \`unverifiable\` until you add these lines before the last"
    echo "     \`USER vertair\`, build the image again and recreate the container:"
    echo ""
    sed -n "/^# The browser that checks a running page/,/^\$/p" "$REPO_ROOT/Docker Templates/Dockerfile-node.template"
  } >&2
fi

if [[ ! -f "$PROJECT_DIR/.env" ]]; then
  # This file holds the Claude credential and the GitHub PAT, so it is
  # readable only by its owner — the same rule the platform's own derived
  # environment files follow. Created 0600 rather than chmod-ed
  # afterwards, so it is never briefly world-readable.
  ( umask 077
    cat > "$PROJECT_DIR/.env" <<ENVFILE
PROJECT_NAME=${PROJECT_NAME}
REDIS_HOST=vertair-redis
${CREDENTIAL_VAR}=${!CREDENTIAL_VAR:-}
GITHUB_URL=${GITHUB_URL:-}
GH_TOKEN=${GH_TOKEN:-}
ENVFILE
  )
  chmod 600 "$PROJECT_DIR/.env"
  echo "Created: $PROJECT_DIR/.env"
  if [[ -z "${!CREDENTIAL_VAR:-}" ]]; then
    echo "  ** $CREDENTIAL_VAR not found in $HQ_ENV — fill it in before building."
  fi
  if [[ -z "${GH_TOKEN:-}" ]]; then
    echo "  ** GH_TOKEN is blank — fill it in before the first agent run."
    echo "     Generate a fine-grained PAT at: https://github.com/settings/tokens?type=beta"
    echo "     Repository access: this repo only"
    echo "     Required permissions: Contents (read/write), Pull requests (read/write), Commit statuses (read/write), Actions (read/write), Administration (read/write), Metadata (read)"
  fi
else
  # The project's .env already exists, so a credential changed since it was
  # created would otherwise never reach the project: its agents would fail
  # with a 401 while the install reported success. Only the Claude
  # credential's line is touched. Every other line keeps its bytes and its
  # order — GH_TOKEN included, since a project may carry its own GitHub
  # token — and an empty value never replaces a stored one. The value is
  # data: it is compared and written with printf '%s', never handed to
  # sed, awk or a shell as a pattern or as code, and it is never printed.
  # The file is rebuilt beside the original and moved over it in one step,
  # created 0600 so it is never readable by anyone but its owner.
  new_credential="${!CREDENTIAL_VAR:-}"
  if [[ -n "$new_credential" && "$new_credential" == *$'\n'* ]]; then
    echo "  ** $CREDENTIAL_VAR in $HQ_ENV spans more than one line — $PROJECT_DIR/.env was left unchanged."
  elif [[ -n "$new_credential" ]]; then
    stored_credential=""
    stored_found=false
    if stored_credential="$(read_env_value "$PROJECT_DIR/.env" "$CREDENTIAL_VAR")"; then
      stored_found=true
    fi
    if [[ "$stored_found" != "true" || "$stored_credential" != "$new_credential" ]]; then
      # The line read_env_value reads is the last match, so that is the
      # line replaced; with no match the line is appended.
      target_line=0
      line_no=0
      while IFS= read -r env_line || [[ -n "$env_line" ]]; do
        line_no=$((line_no + 1))
        [[ "$env_line" =~ ^[[:space:]]*"$CREDENTIAL_VAR"= ]] && target_line=$line_no
      done < "$PROJECT_DIR/.env"
      env_tmp="$(umask 077; mktemp "$PROJECT_DIR/.env.XXXXXX")"
      {
        line_no=0
        ends_with_newline=true
        while IFS= read -r env_line || { [[ -n "$env_line" ]] && ends_with_newline=false; }; do
          line_no=$((line_no + 1))
          if [[ $line_no -eq $target_line ]]; then
            printf '%s=%s' "$CREDENTIAL_VAR" "$new_credential"
          else
            printf '%s' "$env_line"
          fi
          [[ "$ends_with_newline" == "true" ]] && printf '\n'
        done < "$PROJECT_DIR/.env"
        if [[ $target_line -eq 0 ]]; then
          [[ "$ends_with_newline" == "true" ]] || printf '\n'
          printf '%s=%s\n' "$CREDENTIAL_VAR" "$new_credential"
        fi
      } > "$env_tmp"
      chmod 600 "$env_tmp"
      mv -f "$env_tmp" "$PROJECT_DIR/.env"
      echo "Updated $CREDENTIAL_VAR in $PROJECT_DIR/.env"
    fi
    unset stored_credential stored_found target_line line_no env_line env_tmp ends_with_newline
  fi
  unset new_credential
fi

# --- The project's token for Core's API (Agent Runtime REQ-03, C13) ---
# The runtime reads the project's own token from VERTAIR_CORE_TOKEN in the
# project's .env, and the PM Agents container reads the same token from
# services/pm-agents/credentials/core-tokens/<project>, which its
# copy-credentials copies to /run/secrets/core/<project>. Both are written
# here, whether or not .env was just created: a project initialised before
# the runtime has a .env and no token. A token is issued only when neither
# place holds one, because the command prints it once. The value is never
# echoed.
CORE_TOKEN_DIR="${VERTAIR_CORE_TOKENS_DIR:-$REPO_ROOT/services/pm-agents/credentials/core-tokens}"
CORE_TOKEN_FILE="$CORE_TOKEN_DIR/$PROJECT_NAME"
env_token=""
if [[ -f "$PROJECT_DIR/.env" ]]; then
  env_token="$(sed -n 's/^VERTAIR_CORE_TOKEN=//p' "$PROJECT_DIR/.env" | tail -n 1)"
fi
file_token=""
if [[ -f "$CORE_TOKEN_FILE" && ! -L "$CORE_TOKEN_FILE" ]]; then
  file_token="$(head -n 1 "$CORE_TOKEN_FILE")"
fi
core_token="${env_token:-$file_token}"
if [[ -z "$core_token" ]]; then
  # The Core API container prints the token once on standard output.
  core_token="$(docker exec core-api python manage.py issue_project_token --project "$PROJECT_NAME" 2>/dev/null | head -n 1 || true)"
  if [[ -z "$core_token" ]]; then
    echo "  ** No token for Core's API was issued for $PROJECT_NAME (is the core service running?)."
    echo "     Re-run this script once it is; the project's runtime cannot reach Core without one."
  fi
fi
if [[ -n "$core_token" ]]; then
  if [[ -z "$env_token" ]]; then
    ( umask 077; printf 'VERTAIR_CORE_TOKEN=%s\n' "$core_token" >> "$PROJECT_DIR/.env" )
    chmod 600 "$PROJECT_DIR/.env"
    echo "Wrote the project's Core token to $PROJECT_DIR/.env"
  fi
  if [[ -z "$file_token" ]]; then
    mkdir -p "$CORE_TOKEN_DIR"
    rm -f "$CORE_TOKEN_FILE"
    ( umask 077; printf '%s\n' "$core_token" > "$CORE_TOKEN_FILE" )
    echo "Wrote the project's Core token to $CORE_TOKEN_FILE"
  fi
fi
unset core_token env_token file_token

# --- Generate CLAUDE.md stub ---
if [[ ! -f "$SRC_DIR/CLAUDE.md" ]]; then
  cat > "$SRC_DIR/CLAUDE.md" <<CLAUDEMD
# ${PROJECT_NAME} — Project Notes

<!-- Fill in each section before the first agent runs.
     Write only what the code cannot tell an agent. Agents find the layout of the project
     by listing and searching the tree, so do not list directories, entry points or agents. -->

## Framework / Runtime
<!-- e.g. Node 22 + Express, plain HTML/CSS, React + Vite, Python 3.11 + FastAPI -->

## Conventions
<!-- Non-obvious patterns agents need to follow:
     e.g. CSS modules, named exports only, all API responses wrapped in { data, error } -->

## Test Framework
<!-- e.g. Jest + React Testing Library, pytest, or "none configured" -->
CLAUDEMD
  echo "Created: $SRC_DIR/CLAUDE.md (fill in before first agent run)"
fi

# --- Initialise git repository ---
# The git repo lives in src/ — agents work there and must not see Dockerfile/.env
echo ""
echo "Setting up version control..."

if [[ -d "$SRC_DIR/.git" ]]; then
  echo "  Git repository already exists — skipping init."
else
  git -C "$SRC_DIR" init -q
  echo "  Initialised git repository in src/."
fi

if [[ ! -f "$SRC_DIR/.gitignore" ]]; then
  cat > "$SRC_DIR/.gitignore" <<'GITIGNORE'
node_modules/
*.log
GITIGNORE
  echo "  Created .gitignore"
fi

if [[ -n "$GITHUB_URL" ]]; then
  # Set HTTPS remote
  git -C "$SRC_DIR" remote add origin "$GITHUB_URL" 2>/dev/null || \
    git -C "$SRC_DIR" remote set-url origin "$GITHUB_URL"
  echo "  Remote 'origin' → $GITHUB_URL"

  # The branch src/ has checked out is the one pushed, and the one a missing
  # dev, beta or prod is created from. A repository cloned into src/ before
  # this script ran may have no main or master at all.
  # Checked before the commit below, which a detached HEAD would strand.
  if ! DEFAULT_BRANCH=$(git -C "$SRC_DIR" symbolic-ref --quiet --short HEAD); then
    echo "Error: $SRC_DIR has no branch checked out (detached HEAD)." >&2
    echo "Check out the branch to push, then re-run this script." >&2
    exit 1
  fi

  git -C "$SRC_DIR" add .
  if ! git -C "$SRC_DIR" diff --cached --quiet; then
    git -C "$SRC_DIR" commit -q -m "chore: initialise project"
    echo "  Initial commit created."
  fi

  if [[ -n "$GH_TOKEN" ]]; then
    # Runs git with the fine-grained PAT authenticating over HTTPS, without
    # ever putting the token on git's own command line — an argument there
    # sits in the host's process table, readable by any local user for as
    # long as the call lasts, the same exposure create-admin.sh's
    # --env-file fix closes for the admin password. The credential.helper
    # value is single-quoted, so this command line expands nothing; the
    # helper subshell reads GH_TOKEN from its own inherited environment
    # when git actually invokes it, and GH_TOKEN is exported only to that
    # one command.
    git_with_token() {
      GH_TOKEN="$GH_TOKEN" git -C "$SRC_DIR" \
        -c 'credential.helper=!f() { echo username=oauth2; echo "password=$GH_TOKEN"; }; f' \
        "$@"
    }

    echo "  Pushing '$DEFAULT_BRANCH' to GitHub..."
    if ! push_output=$(git_with_token push --set-upstream origin "refs/heads/$DEFAULT_BRANCH" 2>&1); then
      echo "Error: could not push '$DEFAULT_BRANCH' to $GITHUB_URL:" >&2
      echo "$push_output" >&2
      exit 1
    fi
    echo "  Pushed to GitHub."

    # --- Create dev/beta/prod branches + branch protection ---
    # The promoted CI/CD flow (Jenkins auto-merge to dev, automatic dev->beta
    # promotion, PR-gated beta->prod) has nothing to operate on without these
    # three branches existing on the new repo. Protection settings mirror
    # setup/JenkinsConfig.md §7 exactly — do not change these without updating
    # that doc too.
    echo ""
    echo "  Setting up dev/beta/prod branches..."

    OWNER_REPO=$(echo "$GITHUB_URL" | sed -E 's#^https://github\.com/##; s#\.git$##')

    if [[ -z "$OWNER_REPO" || "$OWNER_REPO" == "$GITHUB_URL" ]]; then
      echo "  Warning: could not parse '<owner>/<repo>' out of $GITHUB_URL."
      echo "  Create dev/beta/prod and apply protection manually per setup/JenkinsConfig.md §7."
    elif ! command -v gh &> /dev/null; then
      echo "  Warning: 'gh' CLI not found on this host."
      echo "  Create dev/beta/prod and apply protection manually per setup/JenkinsConfig.md §7."
    else
      for branch in dev beta prod; do
        # Only exit code 2 means the branch is missing. Any other failure
        # leaves that unknown, and a push then could move an existing branch.
        lookup_status=0
        git_with_token ls-remote --exit-code origin "refs/heads/$branch" > /dev/null 2>&1 || lookup_status=$?
        if [[ "$lookup_status" -eq 0 ]]; then
          echo "  Branch '$branch' already exists on origin — skipping creation."
        elif [[ "$lookup_status" -ne 2 ]]; then
          echo "  Warning: could not check whether branch '$branch' exists on origin — skipping creation. If it is missing, create it manually from $DEFAULT_BRANCH."
        else
          git_with_token push origin "refs/heads/${DEFAULT_BRANCH}:refs/heads/${branch}" 2>/dev/null \
            && echo "  Created branch '$branch'." \
            || echo "  Warning: could not create branch '$branch' — create it manually from $DEFAULT_BRANCH."
        fi
      done

      apply_branch_protection
    fi
  else
    echo ""
    echo "  Skipping push — GH_TOKEN not provided."
    echo "  When ready, fill in GH_TOKEN in $PROJECT_DIR/.env and push manually:"
    echo "    git -C $SRC_DIR push -u origin $DEFAULT_BRANCH"
    echo "  Then create dev/beta/prod and apply protection per setup/JenkinsConfig.md §7."
  fi
fi

if [[ "$CONNECT_JIRA" == "true" ]]; then
  # --- Create Jira project ---
  echo ""
  echo "Checking Jira..."

  EXISTING_PROJECT=$(jira_get "/project/$PROJECT_KEY" | jq -r '.key // empty' 2>/dev/null || true)
  if [[ -n "$EXISTING_PROJECT" ]]; then
    echo "  Jira project $PROJECT_KEY already exists — skipping creation."
    PROJECT_ID=$(jira_get "/project/$PROJECT_KEY" | jq -r '.id')
  else
    echo "  Creating Jira project $PROJECT_KEY..."
    ACCOUNT_ID=$(jira_get "/myself" | jq -r '.accountId')

    CREATE_RESPONSE=$(jira_post "/project" "$(jq -n \
      --arg key "$PROJECT_KEY" \
      --arg name "$PROJECT_NAME" \
      --arg lead "$ACCOUNT_ID" \
      '{
        key: $key,
        name: $name,
        projectTypeKey: "software",
        projectTemplateKey: "com.pyxis.greenhopper.jira:gh-kanban-template",
        leadAccountId: $lead
      }')")

    PROJECT_ID=$(echo "$CREATE_RESPONSE" | jq -r '.id // empty')
    if [[ -z "$PROJECT_ID" ]]; then
      echo "Error creating Jira project:"
      echo "$CREATE_RESPONSE" | jq .
      exit 1
    fi
    echo "  Created: $PROJECT_KEY (id: $PROJECT_ID)"
  fi

  # --- Configure workflow ---
  setup_project_workflow

  # --- Add fields to project screens ---
  echo ""
  echo "Adding custom fields to project screens..."

  FIELD_IDS=$(get_field_ids)
  SCREEN_IDS=$(get_project_screen_ids "$PROJECT_ID")

  if [[ -z "$SCREEN_IDS" ]]; then
    echo "  Warning: could not determine project screens — add fields manually via Project Settings → Issue Layout."
  else
    while IFS= read -r screen_id; do
      echo "  Screen $screen_id:"
      while IFS= read -r field_id; do
        add_field_to_screen "$screen_id" "$field_id"
        echo "    + $field_id"
      done <<< "$FIELD_IDS"
    done <<< "$SCREEN_IDS"
  fi
fi

# --- Register in services/scrummaster/config/projects.json ---
# Without an entry here, startWebhookConsumers() never starts a consumer for
# this project — events land durably in Redis Streams but are never consumed,
# forever, with no error anywhere. This step is what closes that gap.
echo ""
echo "Registering $PROJECT_NAME in services/scrummaster/config/projects.json..."
# Overridable so tests can point this at a temp fixture instead of the
# real registry — see setup/graphs/engine/test/config-init-cli.test.js.
PROJECTS_CONFIG="${VERTAIR_PROJECTS_CONFIG:-$REPO_ROOT/services/scrummaster/config/projects.json}"
# The agents a new project enables: every installed agent whose manifest entry
# does not set assignableByRefinement to false, and the Quality Engineer, which
# sets it and verifies each pull request (Pull Request Verification REQ-10).
# The two PM Agents and the Archivist stay out. They are read from the module
# manifests (Roster Changes REQ-06). This script runs on the host, so it reads
# the checkout's setup/modules unless VERTAIR_MODULES_PATH names another
# directory (a test points it at a fixture); it never falls back to
# /agent-docs/modules, which exists only inside a container.
MODULES_PATH="${VERTAIR_MODULES_PATH:-$REPO_ROOT/setup/modules}"
shopt -s nullglob
MANIFESTS=("$MODULES_PATH"/*/package.json)
shopt -u nullglob
if [[ ${#MANIFESTS[@]} -eq 0 ]]; then
  echo "ERROR: no module manifest (package.json) under $MODULES_PATH, so no agents to enable." >&2
  exit 1
fi
PROJECT_AGENTS=$(jq -cn '[inputs | (.vertair.agents // {}) | to_entries[] | select(.value.assignableByRefinement != false or .key == "quality-engineer-agent") | .key]
                         | reduce .[] as $id ([]; if index($id) then . else . + [$id] end)' "${MANIFESTS[@]}")
if jq -e --arg name "$PROJECT_NAME" '.projects[] | select(.name == $name)' "$PROJECTS_CONFIG" >/dev/null 2>&1; then
  # A project registered before REQ-10 gets the Quality Engineer when it is
  # missing. Nothing else in its entry changes: an operator may have edited it.
  if jq -e --arg name "$PROJECT_NAME" --argjson offered "$PROJECT_AGENTS" \
       '($offered | index("quality-engineer-agent")) and any(.projects[]; .name == $name and (.agents | index("quality-engineer-agent") | not))' \
       "$PROJECTS_CONFIG" >/dev/null; then
    TMP_PROJECTS_CONFIG=$(mktemp)
    jq --arg name "$PROJECT_NAME" \
       '(.projects[] | select(.name == $name) | .agents) |= (if index("quality-engineer-agent") then . else . + ["quality-engineer-agent"] end)' \
       "$PROJECTS_CONFIG" > "$TMP_PROJECTS_CONFIG"
    # Written in place, so the file keeps its mode.
    cat "$TMP_PROJECTS_CONFIG" > "$PROJECTS_CONFIG"
    rm -f "$TMP_PROJECTS_CONFIG"
    echo "  Already registered — added quality-engineer-agent to its agents."
    echo "  Core and ScrumMaster read this file only when they start: restart both."
  else
    echo "  Already registered — skipping."
  fi
else
  TMP_PROJECTS_CONFIG=$(mktemp)
  jq --arg name "$PROJECT_NAME" \
     --arg key "$PROJECT_KEY" \
     --argjson agents "$PROJECT_AGENTS" \
     '.projects += [{name: $name, jiraProjectKey: (if $key == "" then null else $key end), agents: $agents}]' \
     "$PROJECTS_CONFIG" > "$TMP_PROJECTS_CONFIG"
  mv "$TMP_PROJECTS_CONFIG" "$PROJECTS_CONFIG"
  echo "  Added."
fi

# --- Done ---
echo ""
echo "Done."
echo ""
if [[ "$CONNECT_JIRA" != "true" ]]; then
  echo "  Initialised in local mode (default) — no Jira project or workflow was created."
  echo "  To connect this project to Jira later, re-run with --connect-jira."
  echo ""
fi
echo "Next steps:"
echo "  1. Fill in $SRC_DIR/CLAUDE.md (framework, conventions, test framework)"
next_step=2
# Adding the Dockerfile by hand is the interactive path's step. A
# --config caller installs it from the stack's template itself, straight
# after this script returns, so telling it to write one here would be
# telling it to do the very thing it must not do.
if [[ -z "$CONFIG_FILE" ]]; then
  echo "  $next_step. Add a Dockerfile to $PROJECT_DIR (see Dockerfile-node.template or Dockerfile-python.template)"
  next_step=$((next_step + 1))
fi
echo "  $next_step. docker compose build && docker compose up -d"
next_step=$((next_step + 1))
echo "  $next_step. docker compose exec dev tini -s -- node /agent-docs/runtime/main.ts &"
next_step=$((next_step + 1))
# The PM Agents container reads projects.json and the Core tokens under
# services/pm-agents/credentials/ once, when it starts, so a project added
# here has no PM Agent until it restarts. This script does not restart it:
# that would end the work the container has in hand, and only a person knows
# whether that is acceptable. The full install restarts it in its own step
# (scripts/startup/start-project.sh), but a hand run with --config looks the
# same from here, so the step is printed in every mode.
echo "  $next_step. docker restart pm-agents"
echo "     pm-agents reads the project list and Core tokens only when it starts, so"
echo "     $PROJECT_NAME has no PM Agent until it restarts. A restart ends the work it has"
echo "     in hand. The full install (scripts/startup/) does this restart by itself."
echo ""
if [[ -z "${GITHUB_URL:-}" ]]; then
  LOCAL_BRANCH=$(git -C "$SRC_DIR" symbolic-ref --quiet --short HEAD) || LOCAL_BRANCH="<branch>"
  echo "  Git: repository initialised locally. When you've created the GitHub repo:"
  echo "    git -C $SRC_DIR remote add origin https://github.com/org/repo.git"
  echo "    git -C $SRC_DIR push -u origin $LOCAL_BRANCH"
  echo "  Then create dev/beta/prod and apply protection per setup/JenkinsConfig.md §7."
  echo ""
fi
