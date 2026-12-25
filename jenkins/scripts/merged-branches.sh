#!/usr/bin/env bash
# Deletes the branches of pull requests that have merged into `dev`, and reports
# a commit that was pushed to such a branch after the merge:
#
#   merged-branches.sh delete <file>
#   merged-branches.sh report <branch>
#
# Both run inside the project's checkout, with git credentials that can push.
#
# `delete`: the integration build's `Delete merged branches` stage runs it.
# <file> is what the build's `Resolve` stage wrote: one line for each merged
# commit in the build's range, oldest first, with these tab-separated fields:
#
#   <pull request url> <merged: true|false> <base branch>
#   <branch is in the same repository: true|false> <merged head commit> <branch>
#
# Each delete is one conditional push that names the merged head commit:
#
#   git push --force-with-lease=refs/heads/<branch>:<merged head> origin :refs/heads/<branch>
#
# The remote deletes the branch only if its head is still that commit at that
# moment, so a commit pushed after the merge is never lost. There is no other
# delete here, and no second attempt without the condition.
#
# `report`: the `Report a late push` stage of a build of the branch itself runs
# it. The branch was pushed to, or created again, after the deletion ran. This
# mode only reports and never deletes.
#
# Both modes report in the same way. They publish one `late_branch_push` message
# to the gateway stream of $PROJECT_NAME, with the pull request, the branch and
# its head commit. The same commit can be reported by several builds: Core keys
# its comment on the pull request and the commit, so it comments once.
#
# Neither a branch that stays nor a report that fails is a failure of the build,
# so the script always exits 0. A line that starts with WARN: names a branch
# that should have gone and did not, or a check or report that was not made.
export LC_ALL=C GIT_TERMINAL_PROMPT=0

# The branches that agents create and the pipeline merges by itself.
AGENT_BRANCH='^(feature|bugfix|chore)/'

warn() { printf 'WARN: %s\n' "$*" >&2; }

# Prints the commit `origin` has for a branch now, or nothing when there is no
# such branch. Fails when the remote does not answer.
remote_head() {
  local out status=0
  out=$(git ls-remote --exit-code origin "refs/heads/$1") || status=$?
  # 2 is git's answer for "no such ref"; anything else is no answer at all.
  if [[ $status -eq 2 ]]; then return 0; fi
  if [[ $status -ne 0 ]]; then return 1; fi
  # ls-remote also lists a ref that only ends in this name.
  awk -v ref="refs/heads/$1" '$2 == ref { print $1 }' <<< "$out"
}

# The reason why this pull request's branch may not be deleted, or nothing when
# it may. The name test is a list of what may go, not of what must stay.
reason_to_keep() {
  local merged=$1 base=$2 same_repo=$3 head=$4 branch=$5
  if [[ ! $branch =~ $AGENT_BRANCH ]]; then
    echo 'only feature/, bugfix/ and chore/ branches are deleted'
  elif ! git check-ref-format "refs/heads/$branch"; then
    echo 'its name is not a valid branch name'
  elif [[ $merged != true ]]; then
    echo 'the pull request is not merged'
  elif [[ $base != dev ]]; then
    echo 'the pull request was not into dev'
  elif [[ $same_repo != true ]]; then
    echo 'the branch is not in this repository'
  elif [[ ! $head =~ ^[0-9a-f]{40}$ ]]; then
    echo 'the merged head commit is not known'
  fi
}

# Publishes the report of a branch whose head is not merged work, or says why
# there is none. The lookup asks for every state and every page, because a branch
# can carry several pull requests one after the other. A fork can have a branch
# of the same name, so only pull requests from this repository's branch count.
#
# An open pull request into any base carries the work. A head that one of the
# merged pull requests ended at is merged work. Otherwise the report names the
# pull request into `dev` that merged last.
report_late_push() {
  local branch=$1 head=$2 query prs verdict url
  if ! query=$(jq -rn --arg branch "$branch" '$branch | @uri') ||
     ! prs=$(gh api "repos/{owner}/{repo}/pulls?state=all&per_page=100&head={owner}:$query" --paginate) ||
     ! verdict=$(jq -rs --arg branch "$branch" --arg head "$head" '
        [.[][] | select(.head.ref == $branch and .head.repo != null
                        and .head.repo.full_name == .base.repo.full_name)]
        | [.[] | select(.merged_at != null and .base.ref == "dev")] as $merged
        | if any(.[]; .state == "open") then "an open pull request uses it"
          elif $merged == [] then "no pull request from it has merged into dev"
          elif any($merged[]; .head.sha == $head) then "that commit is merged"
          else "late " + ($merged | max_by([.merged_at, .number]) | .html_url) end' <<< "$prs"); then
    warn "$branch at $head was not checked for a late push: the pull request lookup failed"
    return
  fi
  if [[ $verdict != 'late '* ]]; then
    echo "$branch at $head is not reported: $verdict"
    return
  fi

  url=${verdict#late }
  if jq -nc --arg url "$url" --arg branch "$branch" --arg head "$head" \
      '{type:"late_branch_push",pull_request:$url,branch:$branch,head_commit:$head}' \
      | node /agent-docs/commons/tools/gateway-publish.js "${PROJECT_NAME:-}" -; then
    echo "Reported $head, pushed to $branch after $url merged"
  else
    warn "$head, pushed to $branch after $url merged, was not reported: the message was not published"
  fi
}

report_branch() {
  local branch=$1 now
  if [[ ! $branch =~ $AGENT_BRANCH ]] || ! git check-ref-format "refs/heads/$branch"; then
    echo "${branch:-The branch} is not reported: only feature/, bugfix/ and chore/ branches are"
  elif ! now=$(remote_head "$branch"); then
    warn "$branch was not checked for a late push: the remote did not answer"
  elif [[ -z $now ]]; then
    echo "$branch is not reported: it is already gone"
  else
    report_late_push "$branch" "$now"
  fi
}

delete_merged() {
  local file=$1 records=() seen=$'\n' line i reason now later
  # The branches that have moved, with the commit each one is at now.
  local -A moved=()
  if [[ ! -r $file ]]; then
    warn "no list of merged pull requests at '$file', so no branch is deleted"
    return
  fi
  mapfile -t records < "$file"

  for i in "${!records[@]}"; do
    line=${records[i]}
    # Several commits of one pull request give the same line.
    if [[ -z $line || $seen == *$'\n'"$line"$'\n'* ]]; then continue; fi
    seen+=$line$'\n'

    # Not IFS=$'\t': `read` joins consecutive tabs, and an empty field would
    # then move every later field one place.
    local url='' merged='' base='' same_repo='' head='' branch=''
    IFS=$'\x1f' read -r url merged base same_repo head branch <<< "${line//$'\t'/$'\x1f'}"

    reason=$(reason_to_keep "$merged" "$base" "$same_repo" "$head" "$branch")
    if [[ -n $reason ]]; then
      echo "Kept ${branch:-the branch} of $url: $reason"
      continue
    fi

    if git push "--force-with-lease=refs/heads/$branch:$head" origin ":refs/heads/$branch"; then
      echo "Deleted $branch at $head, merged by $url"
      continue
    fi

    # Git gives a moved branch, an absent branch and a refusal the same exit
    # status. What the remote holds now tells them apart.
    if ! now=$(remote_head "$branch"); then
      warn "$branch of $url was not deleted: the remote did not answer"
    elif [[ -z $now ]]; then
      echo "$branch of $url is already gone"
    elif [[ $now == "$head" ]]; then
      warn "$branch of $url was not deleted: the remote refused"
    else
      # A branch can carry two pull requests one after the other. At the first
      # one's turn it is at the second one's head, which has its own line below.
      later=$(printf '%s\n' "${records[@]:i+1}" | awk -F '\t' -v h="$now" -v b="$branch" '$5 == h && $6 == b' | head -1)
      if [[ -z $later ]]; then
        warn "$branch of $url was kept: it is at $now, not at the merged head $head"
        moved[$branch]=$now
      fi
    fi
  done

  # Last, so that a slow lookup or publish delays no deletion. Two merged pull
  # requests from one branch give one report.
  for branch in "${!moved[@]}"; do
    report_late_push "$branch" "${moved[$branch]}"
  done
}

case "${1:-}" in
  delete) delete_merged "${2:-}" ;;
  report) report_branch "${2:-}" ;;
  *) warn "usage: merged-branches.sh delete <file> | report <branch>" ;;
esac
exit 0
