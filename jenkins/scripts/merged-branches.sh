#!/usr/bin/env bash
# Deletes the branches of pull requests that have merged into `dev`:
#
#   merged-branches.sh delete <file>
#
# The integration build's `Delete merged branches` stage runs it inside the
# project's checkout, with git credentials that can push. <file> is what the
# build's `Resolve` stage wrote: one line for each merged commit in the build's
# range, oldest first, with these tab-separated fields:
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
# A branch that stays is not a failure of the build that merged it, so the
# script always exits 0. A line that starts with WARN: names a branch that
# should have gone and did not.
export LC_ALL=C GIT_TERMINAL_PROMPT=0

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
  if [[ ! $branch =~ ^(feature|bugfix|chore)/ ]]; then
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

delete_merged() {
  local file=$1 records=() seen=$'\n' line i reason now later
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
      fi
    fi
  done
}

case "${1:-}" in
  delete) delete_merged "${2:-}" ;;
  *) warn "usage: merged-branches.sh delete <file>" ;;
esac
exit 0
