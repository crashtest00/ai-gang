#!/usr/bin/env bash
# Cuts a release candidate, in the release-candidate job:
#
#   release-cut.sh cut <work-item-id>
#   release-cut.sh open-pr <work-item-id> <candidate>
#
# Both run inside a fresh clone of the project's repository (checkout-project.sh
# makes it), with `gh` authenticated (GITHUB_TOKEN).
#
# `cut` pins the commit that Beta runs, sends Core ($WORKITEM_SERVICE_URL) the
# facts of the cut, and does what Core answers. It pushes nothing. It prints:
#   DECISION=cut|refused|not-requested
#   CANDIDATE_SHA=<the commit that Core answered; only when it is cut>
# for the calling pipeline stage to capture via `sh(returnStdout: true)`. On
# "cut" the candidate is checked out. It can differ from the pin: a release
# whose candidate is already recorded keeps it, wherever Beta has moved since.
# "refused" and "not-requested" are answers and not failures. Core has already
# written the reason of a refusal on the release.
#
# `open-pr` pushes release/<candidate> and leaves one open pull request from it
# into `prod` with this release's title. close-release-pr.sh finds the pull
# request by that title.
#
# Every fact that cannot be read ends the script with an error, so that the job
# fails and cuts nothing.
#
# Requires: git, gh, jq and curl.
set -euo pipefail
export LC_ALL=C GIT_TERMINAL_PROMPT=0

DEPLOYED_REF=refs/vertair/beta-deployed
DEFINITION_OF_DONE=docs/release-definition-of-done.md
DESKTOP_WORKFLOW=.github/workflows/build-desktop.yml

fail() {
  printf 'release-cut.sh: %s\n' "$*" >&2
  exit 1
}

# Prints the commit that Beta runs. The project's own build records it, last of
# all, in DEPLOYED_REF. `beta` itself is pushed before the deployment, so its
# tip can be a commit that Beta never ran. It serves only a project that has no
# record yet.
deployed_commit() {
  local found=0
  git ls-remote --exit-code origin "$DEPLOYED_REF" > /dev/null || found=$?
  case $found in
    0)
      git fetch --quiet origin "+$DEPLOYED_REF:$DEPLOYED_REF" >&2 || fail "could not fetch $DEPLOYED_REF"
      git rev-parse --verify "$DEPLOYED_REF^{commit}"
      ;;
    2) # git's answer for "no such ref"; anything else is no answer at all.
      echo "$DEPLOYED_REF does not exist yet, so the tip of beta is the candidate" >&2
      git rev-parse --verify 'origin/beta^{commit}'
      ;;
    *) fail "could not read $DEPLOYED_REF from origin (git ls-remote exited $found)" ;;
  esac
}

# Writes the text of a file at a commit to <dest>. Returns 1 when the commit has
# no such file. A file that is there and cannot be read ends the script.
#
#   file_at <commit> <path> <dest>
file_at() {
  local entry mode
  entry=$(git ls-tree --full-tree "$1" -- "$2") || fail "could not look for $2 at $1"
  if [[ -z $entry ]]; then return 1; fi
  mode=${entry%% *}
  # A symbolic link holds a path and not the text, and a folder holds no text.
  if [[ $mode != 100* ]]; then fail "$2 at $1 is not a regular file (mode $mode)"; fi
  git cat-file blob "$1:$2" > "$3" || fail "could not read $2 at $1"
}

# Looks up the merged pull request into `dev` of each commit of the range, and
# writes $TMP/pull-requests.json and $TMP/commits.json, both oldest first. A
# pull request that put several commits on `dev` is listed once, with the last.
contained() {
  local base=$1 pin=$2 sha
  # Only the candidate's first-parent line, but without anything that `prod`
  # reaches through any parent. `prod` holds each earlier candidate as the
  # second parent of a merge commit.
  git rev-list --first-parent --reverse "$base..$pin" > "$TMP/range"
  : > "$TMP/looked-up"
  while read -r sha; do
    # The braces are gh's own placeholders for this clone's repository.
    gh api "repos/{owner}/{repo}/commits/$sha/pulls" > "$TMP/pulls.json" < /dev/null \
      || fail "could not look up the pull request of commit $sha"
    jq -cs --arg sha "$sha" '
      if length == 1 and (.[0] | type) == "array" then .[0] else error("not one list") end
      | [.[] | select(.merged_at != null and .base.ref == "dev")][0]
      | if . == null then {commit: $sha}
        else {
          url: .html_url, commit: $sha, branch: .head.ref,
          breaking: ((.body // "") | split("\n") | any(startswith("BREAKING CHANGE:")))
        } end' "$TMP/pulls.json" >> "$TMP/looked-up" \
      || fail "the code host's answer for commit $sha is not a list of pull requests"
  done < "$TMP/range"
  jq -s 'reduce (.[] | select(.url)) as $p ([]; map(select(.url != $p.url)) + [$p])' "$TMP/looked-up" > "$TMP/pull-requests.json"
  jq -s 'map(select(.url | not) | .commit)' "$TMP/looked-up" > "$TMP/commits.json"
}

# Writes the facts of the cut to $TMP/facts.json. Text from outside, such as a
# branch name or a file, reaches jq through files and never through a command.
write_facts() {
  local base=$1 pin=$2
  contained "$base" "$pin"

  git for-each-ref --format='%(refname:strip=2)' refs/tags > "$TMP/tag-names"
  jq -R . "$TMP/tag-names" | jq -s . > "$TMP/tags.json"

  # Only a desktop project declares its version. One with no version that can be
  # read declares none, and Core then proposes one from the last tag.
  echo null > "$TMP/declared.json"
  if file_at "$pin" "$DESKTOP_WORKFLOW" "$TMP/workflow" && file_at "$pin" package.json "$TMP/package.json"; then
    jq '.version | if type == "string" then . else null end' "$TMP/package.json" > "$TMP/declared.json" \
      || { echo "package.json at $pin has no version that can be read" >&2; echo null > "$TMP/declared.json"; }
  fi

  echo null > "$TMP/done.json"
  if file_at "$pin" "$DEFINITION_OF_DONE" "$TMP/done"; then
    jq -Rs . "$TMP/done" > "$TMP/done.json"
  fi

  jq -n --arg pin "$pin" --arg base "$base" \
    --slurpfile prs "$TMP/pull-requests.json" --slurpfile commits "$TMP/commits.json" \
    --slurpfile tags "$TMP/tags.json" --slurpfile declared "$TMP/declared.json" \
    --slurpfile done "$TMP/done.json" \
    '{candidateSha: $pin, baseSha: $base, pullRequests: $prs[0], commits: $commits[0],
      versionTags: $tags[0], declaredVersion: $declared[0], definitionOfDone: $done[0]}' > "$TMP/facts.json"
}

cut_candidate() {
  local pin base decision candidate
  pin=$(deployed_commit)
  base=$(git rev-parse --verify 'origin/prod^{commit}')
  echo "Pinned $pin, on the base $base" >&2
  write_facts "$base" "$pin"

  # The time limit is there because the job runs one build at a time, so a call
  # that hangs would hold up every other project's cut. A repeated cut gets the
  # recorded answer.
  if ! curl -sS --fail-with-body --max-time 120 -X POST -H 'Content-Type: application/json' \
    "$WORKITEM_SERVICE_URL/admin/work-items/$WORK_ITEM_ID/release-cut" \
    --data-binary "@$TMP/facts.json" -o "$TMP/answer.json"; then
    if [[ -s $TMP/answer.json ]]; then cat "$TMP/answer.json" >&2; fi
    fail "Core did not decide the cut of release $WORK_ITEM_ID"
  fi

  decision=$(jq -r '.decision' "$TMP/answer.json") || fail "Core's answer is not JSON"
  case $decision in
    refused | not-requested)
      echo "DECISION=$decision"
      return
      ;;
    cut) ;;
    *) fail "Core answered the unknown decision '$decision'" ;;
  esac

  candidate=$(jq -r '.candidateSha' "$TMP/answer.json")
  if [[ ! $candidate =~ ^[0-9a-f]{40}$ ]]; then fail "Core answered no candidate commit: '$candidate'"; fi
  if ! git cat-file -e "$candidate^{commit}" 2> /dev/null; then
    git fetch --quiet origin "$candidate" >&2
  fi
  git checkout --quiet --detach "$candidate" >&2
  echo "DECISION=cut"
  echo "CANDIDATE_SHA=$candidate"
}

# Lists the open pull requests from release/<candidate> into `prod`. The code
# host allows one at a time for the same two branches of this repository. A
# fork's branch of the same name is not this one.
list_open_prs() {
  gh pr list --base prod --head "$BRANCH" --state open --limit 100 \
    --json number,title,headRefOid,isCrossRepository > "$TMP/open.json" \
    || fail "could not list the open pull requests of $BRANCH"
  jq 'map(select(.isCrossRepository | not))' "$TMP/open.json" > "$TMP/own.json"
}

open_pr() {
  local candidate=$1 problem
  BRANCH="release/$candidate"
  # Never forced: a branch that someone has pushed to stays as it is, and the
  # push fails.
  git push origin "$candidate:refs/heads/$BRANCH"

  list_open_prs
  if [[ $(jq length "$TMP/own.json") == 0 ]]; then
    # The list below decides, not this exit code: a refusal is not an answer to
    # the question whether the pull request exists.
    gh pr create --base prod --head "$BRANCH" --title "Release $WORK_ITEM_ID: $BRANCH" \
      --body "Frozen release candidate for $WORK_ITEM_ID. Do not push further commits to this branch — it is pinned to $candidate." \
      || echo "The code host refused to create the pull request of $BRANCH" >&2
    list_open_prs
  fi

  problem=$(jq -r --arg title "Release $WORK_ITEM_ID:" --arg candidate "$candidate" '
    if length == 0 then "there is no open pull request from it into prod"
    elif length > 1 then "\(length) open pull requests go from it into prod"
    elif .[0].title | startswith($title) | not then
      "its open pull request #\(.[0].number) belongs to another release: \(.[0].title)"
    elif .[0].headRefOid != $candidate then
      "the head of its pull request #\(.[0].number) is \(.[0].headRefOid)"
    else "" end' "$TMP/own.json")
  if [[ -n $problem ]]; then fail "cannot use $BRANCH for release $WORK_ITEM_ID: $problem"; fi
}

USAGE='usage: release-cut.sh cut <work-item-id> | open-pr <work-item-id> <candidate>'
MODE="${1:?$USAGE}"
WORK_ITEM_ID="${2:?$USAGE}"
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT

case $MODE in
  cut) cut_candidate ;;
  open-pr) open_pr "${3:?$USAGE}" ;;
  *) echo "$USAGE" >&2; exit 2 ;;
esac
