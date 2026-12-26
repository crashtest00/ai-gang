#!/usr/bin/env bash
# Ships an approved release, in the production-promote job. One subcommand for
# each step, so that a job that stopped can run again and go on:
#
#   release-promote.sh check <work-item-id> <project> <candidate of the trigger>
#   release-promote.sh merge <work-item-id>
#   release-promote.sh report <work-item-id> merge|deployment|tag
#
# All run inside a fresh clone of the project's repository (checkout-project.sh
# makes it), with `gh` authenticated (GITHUB_TOKEN). tag-release.sh is the step
# between the last two reports.
#
# `check` reads the release from Core ($WORKITEM_SERVICE_URL), makes the five
# checks of Release in Vertair REQ-09, and changes nothing. It checks the
# candidate out and prints:
#   RELEASE_RECORDED=true|false
#   CANDIDATE_SHA=<the commit to ship>
#   BASE_SHA=<the tip of prod at the cut>
#   RELEASE_VERSION=<the approved version>
# `merge` prints MERGE_SHA=<the merge commit on prod>. The calling pipeline
# stage captures both via `sh(returnStdout: true)` and gives the values back to
# the later steps in the environment.
#
# RELEASE_RECORDED is false for a project whose external tracker holds the
# status. No approval applies there: the candidate comes from the trigger, the
# merge is decided by the pull request's state, and nothing is reported.
#
# A step that stops writes its reason to .git/vertair-failure in the clone. The
# job's failure comment quotes it.
#
# Requires: git (2.38 or later), gh, jq and curl.
set -euo pipefail
export LC_ALL=C GIT_TERMINAL_PROMPT=0

fail() {
  printf '%s\n' "$*" > .git/vertair-failure
  printf 'release-promote.sh: %s\n' "$*" >&2
  exit 1
}

# Calls Core and writes the answer to $TMP/answer.json.
#
#   core <what the call is for> <path> [<curl option>...]
core() {
  local what=$1 path=$2
  shift 2
  curl -sS --fail-with-body --max-time 120 "$@" "$WORKITEM_SERVICE_URL$path" -o "$TMP/answer.json" \
    || fail "$what: Core did not accept the call. $(head -c 1000 "$TMP/answer.json" 2> /dev/null || true)"
}

read_prod() {
  git fetch --quiet origin '+refs/heads/prod:refs/remotes/origin/prod' >&2 || fail "$1: could not read prod"
  PROD=$(git rev-parse --verify 'refs/remotes/origin/prod^{commit}') || fail "$1: could not read prod"
}

# True when the tip of prod is this release's merge commit. The pull request's
# state is no answer: the code host also marks a pull request as merged when
# another release brought its commits to prod.
merge_is_complete() {
  local parents tree wanted
  parents=$(git rev-list --parents -n 1 "$PROD") || fail "could not read the commit $PROD"
  tree=$(git rev-parse --verify "$PROD^{tree}") || fail "could not read the commit $PROD"
  wanted=$(git rev-parse --verify "$CANDIDATE_SHA^{tree}") || fail "could not read the commit $CANDIDATE_SHA"
  [[ $parents == "$PROD $BASE_SHA $CANDIDATE_SHA" && $tree == "$wanted" ]]
}

# Writes the release's own pull request to $TMP/pr.json, or `null`. The title
# carries the release, because two releases can have had the same candidate.
# The newest one counts, whatever its state.
find_pr() {
  gh pr list --base prod --head "release/$CANDIDATE_SHA" --state all --limit 100 \
    --json number,title,headRefOid,isCrossRepository > "$TMP/prs.json" \
    || fail "$1: could not list the pull requests of release/$CANDIDATE_SHA"
  jq --arg title "Release $WORK_ITEM_ID:" \
    'map(select((.isCrossRepository | not) and (.title | startswith($title)))) | max_by(.number)' \
    "$TMP/prs.json" > "$TMP/pr.json" || fail "$1: the code host's list of pull requests cannot be read"
}

check_approval() {
  local what='Check 1, the approval' status project approved merged
  { read -r status; read -r project; read -r approved; read -r merged; read -r CANDIDATE_SHA; read -r BASE_SHA
    read -r RELEASE_VERSION; } < <(jq -r '
      .status, .project, (.releaseDetail | .approvedRevision, .mergeSha, .candidate_sha, .baseSha, .version)
      | . // "none" | tostring | gsub("\n"; " ")' "$TMP/answer.json") || fail "$what: Core's answer cannot be read"
  if [[ $status != "done" && $merged == none ]]; then
    fail "$what: the release is at $status and not at done, and it has no recorded merge commit"
  fi
  if [[ $project != "$PROJECT" ]]; then fail "$what: the release belongs to the project $project and not to $PROJECT"; fi
  if [[ ! $CANDIDATE_SHA =~ ^[0-9a-f]{40}$ ]]; then fail "$what: the recorded candidate is $CANDIDATE_SHA, which is no commit"; fi
  if [[ $approved != "$CANDIDATE_SHA" ]]; then
    fail "$what: the approved commit is $approved and the recorded candidate is $CANDIDATE_SHA"
  fi
}

check_heads() {
  local what='Check 2, the release branch and its pull request' head
  git ls-remote origin "refs/heads/release/$CANDIDATE_SHA" > "$TMP/branch" || fail "$what: could not read the branch"
  head=$(awk -v ref="refs/heads/release/$CANDIDATE_SHA" '$2 == ref { print $1 }' "$TMP/branch")
  if [[ $head != "$CANDIDATE_SHA" ]]; then
    fail "$what: the head of the branch release/$CANDIDATE_SHA is ${head:-missing} and the candidate is $CANDIDATE_SHA"
  fi
  find_pr "$what"
  head=$(jq -r '.headRefOid // "missing"' "$TMP/pr.json")
  if [[ $head != "$CANDIDATE_SHA" ]]; then
    fail "$what: the head of the release's pull request is $head and the candidate is $CANDIDATE_SHA"
  fi
}

check_trial_merge() {
  local what='Check 4, the trial merge' trial wanted code=0
  wanted=$(git rev-parse --verify "$CANDIDATE_SHA^{tree}") || fail "$what: could not read the candidate"
  # Exit code 1 is a merge with conflicts, and the tree is printed all the same.
  trial=$(git merge-tree --write-tree "$BASE_SHA" "$CANDIDATE_SHA") || code=$?
  if (( code > 1 )); then fail "$what: git could not merge $CANDIDATE_SHA into $BASE_SHA"; fi
  trial=${trial%%$'\n'*}
  if (( code == 1 )) || [[ $trial != "$wanted" ]]; then
    fail "$what: merging the candidate into $BASE_SHA gives the files $trial and not the candidate's files $wanted"
  fi
}

# check_version <true when the merge is complete>
check_version() {
  local what='Check 5, the version' version='^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$' placed highest
  if [[ ! $RELEASE_VERSION =~ $version ]]; then fail "$what: the approved version is $RELEASE_VERSION, which is no version"; fi
  # The code host's tags. The clone can hold older ones.
  git ls-remote --tags origin > "$TMP/tags" || fail "$what: could not read the tags"
  # The commit of an annotated tag is on the line that ends with ^{}.
  placed=$(awk -v tag="refs/tags/$RELEASE_VERSION" '$2 == tag || $2 == tag "^{}" { commit = $1 } END { print commit }' "$TMP/tags")
  highest=$(sed -n 's|^[0-9a-f]*\trefs/tags/||p' "$TMP/tags" | { grep -E "$version" || true; } \
    | if [[ $1 == true && $placed == "$PROD" ]]; then grep -vxF "$RELEASE_VERSION" || true; else cat; fi \
    | sort -V | tail -n 1)
  if [[ -n $highest && $(printf '%s\n' "$highest" "$RELEASE_VERSION" | sort -Vu | tail -n 1) == "$highest" ]]; then
    fail "$what: the highest version tag is $highest and the approved version is $RELEASE_VERSION"
  fi
}

check() {
  local recorded complete=false
  core 'Check 1, the approval' "/work-items/$WORK_ITEM_ID?full=true"
  recorded=$(jq -r '.releaseDetail.recorded | tojson' "$TMP/answer.json") \
    || fail "Check 1, the approval: Core's answer cannot be read"
  BASE_SHA='' RELEASE_VERSION=''
  case $recorded in
    true) check_approval ;;
    false) CANDIDATE_SHA=$TRIGGER_CANDIDATE ;;
    *) fail "Check 1, the approval: Core does not say whether an approval applies to the release $WORK_ITEM_ID" ;;
  esac

  if ! git cat-file -e "$CANDIDATE_SHA^{commit}" 2> /dev/null; then
    git fetch --quiet origin "$CANDIDATE_SHA" >&2 || fail "could not fetch the candidate $CANDIDATE_SHA"
  fi
  if [[ $recorded == true ]]; then
    read_prod 'Check 3, the tip of prod'
    # After a completed merge nothing is left to merge, prod has moved by that
    # merge, and the code host may have deleted the branch.
    if merge_is_complete; then
      complete=true
    else
      check_heads
      if [[ $PROD != "$BASE_SHA" ]]; then
        fail "Check 3, the tip of prod: prod is at $PROD and the release was cut from $BASE_SHA"
      fi
    fi
    check_trial_merge
    check_version "$complete"
  fi

  git checkout --quiet --detach "$CANDIDATE_SHA" >&2 || fail "could not check out the candidate $CANDIDATE_SHA"
  echo "RELEASE_RECORDED=$recorded"
  echo "CANDIDATE_SHA=$CANDIDATE_SHA"
  echo "BASE_SHA=$BASE_SHA"
  echo "RELEASE_VERSION=$RELEASE_VERSION"
}

# A merge commit and not a squash (BF-055): prod keeps dev's history, so its
# files equal the candidate's and the next release merges without a conflict.
merge() {
  local number answer
  read_prod 'The merge'
  if merge_is_complete; then
    echo "prod already has the merge of $CANDIDATE_SHA; not merging again" >&2
  else
    find_pr 'The merge'
    number=$(jq -r '.number // empty' "$TMP/pr.json")
    if [[ -z $number ]]; then fail "The merge: release/$CANDIDATE_SHA has no pull request of this release"; fi
    # The code host refuses the merge when the head is no longer the candidate.
    # The tip of prod decides below, and not this exit code.
    answer=$(gh pr merge "$number" --merge --delete-branch=false --match-head-commit "$CANDIDATE_SHA" 2>&1) || true
    printf '%s\n' "$answer" >&2
    read_prod 'The merge'
    if ! merge_is_complete; then
      fail "The merge: prod is at $PROD, which is not a merge of $CANDIDATE_SHA into $BASE_SHA. The code host answered: $answer"
    fi
  fi
  echo "MERGE_SHA=$PROD"
}

# An external tracker's project. The pull request's state is read first, so a
# re-run after a later step failed skips a merge that already happened (BF-014).
merge_by_state() {
  local branch="release/$CANDIDATE_SHA" state
  state=$(gh pr view "$branch" --json state --jq .state) || fail "could not read the pull request of $branch"
  case $state in
    MERGED) echo "$branch is already merged into prod; not merging again" >&2 ;;
    OPEN) gh pr merge "$branch" --merge --delete-branch=false >&2 || fail "the code host refused to merge $branch" ;;
    *) fail "the pull request of $branch is $state, so there is nothing to merge" ;;
  esac
  echo 'MERGE_SHA='
}

report() {
  local step=$1
  case $step in
    merge) jq -n --arg commit "${MERGE_SHA:?}" '{step: "merge", commit: $commit}' ;;
    deployment) echo '{"step": "deployment"}' ;;
    tag) jq -n --arg tag "${RELEASE_TAG:?}" '{step: "tag", tag: $tag}' ;;
    *) echo "$USAGE" >&2; exit 2 ;;
  esac > "$TMP/step.json"
  core "The report of the $step" "/admin/work-items/$WORK_ITEM_ID/release-steps" \
    -X POST -H 'Content-Type: application/json' --data-binary "@$TMP/step.json"
}

USAGE='usage: release-promote.sh check <work-item-id> <project> <candidate> | merge <work-item-id> | report <work-item-id> merge|deployment|tag'
MODE="${1:?$USAGE}"
WORK_ITEM_ID="${2:?$USAGE}"
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT

if [[ $MODE == check ]]; then
  PROJECT="${3:?$USAGE}"
  TRIGGER_CANDIDATE="${4:-}"
  check
  exit
fi
case $MODE:${RELEASE_RECORDED:?} in
  merge:true) : "${CANDIDATE_SHA:?}" "${BASE_SHA:?}"; merge ;;
  merge:false) : "${CANDIDATE_SHA:?}"; merge_by_state ;;
  report:true) report "${3:?$USAGE}" ;;
  report:false) ;;
  *) echo "$USAGE" >&2; exit 2 ;;
esac
