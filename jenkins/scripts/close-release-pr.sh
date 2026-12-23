#!/usr/bin/env bash
# Closes an abandoned Release's frozen pull request into `prod` and deletes its
# release/<sha> branch:
#
#   close-release-pr.sh <work-item-id>
#
# Run from inside a clone of the project's repository, with `gh` authenticated
# (GITHUB_TOKEN) and the clone able to push (checkout-project.sh sets that up).
# The release-candidate job titles the PR "Release <work-item-id>: release/<sha>"
# and names its head branch release/<sha>, so the Release is found by that
# title: the work-item id is all an abandoned Release's job is given.
#
# A PR that is already merged is left alone: a merged release shipped, and its
# branch is the record of what did. A PR already closed still has its branch
# deleted if it is still there. A Release abandoned before any candidate was cut
# has neither, and the script says so and exits 0.
set -euo pipefail

WORK_ITEM_ID="${1:?usage: close-release-pr.sh <work-item-id>}"

PRS=$(gh pr list --base prod --state all --search "Release ${WORK_ITEM_ID} in:title" --limit 100 \
  --json number,title,state,headRefName \
  --jq ".[] | select(.title | startswith(\"Release ${WORK_ITEM_ID}:\")) | select(.headRefName | startswith(\"release/\")) | select(.state != \"MERGED\") | \"\\(.number) \\(.state) \\(.headRefName)\"")

if [[ -z "$PRS" ]]; then
  echo "No open or closed release PR found for ${WORK_ITEM_ID} — nothing to close."
  exit 0
fi

while read -r number state branch; do
  if [[ "$state" == "OPEN" ]]; then
    gh pr close "$number" --comment "Release ${WORK_ITEM_ID} was abandoned, so this frozen release PR is closed and its branch deleted."
    echo "Closed PR #${number}"
  fi
  if git ls-remote --exit-code --heads origin "$branch" > /dev/null 2>&1; then
    git push origin --delete "$branch"
    echo "Deleted ${branch}"
  else
    echo "${branch} is already gone."
  fi
done <<< "$PRS"
