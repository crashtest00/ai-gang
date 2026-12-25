"""
A commit pushed to the branch of a pull request that has already merged
(repository-hygiene.md REQ-04).

Such a commit reaches nobody, because the merge has already happened. The
project's pipeline finds it with `jenkins/scripts/merged-branches.sh`, which
publishes a `late_branch_push` payload onto the project's gateway stream.
`gateway.js`'s `dispatchGatewayOperation` relays it to `core` as
`recordLateBranchPush`, and `command_consumer.handle_command` dispatches it
here. The payload carries the pull request's web URL, the branch and the
branch's head commit.

When no work item recorded the pull request, the report follows
delivery-monitoring.md REQ-08 like any other unclaimed reference
(`unclaimed.surface_late_push`): a comment on the item that the branch names,
or a row of the project's activity.

The report changes nothing else: no status moves and nobody is dispatched. A
person decides what the commit is for.
"""

from __future__ import annotations

from typing import Any

from . import store, unclaimed
from .beta_deployment import PIPELINE_FAILURE_AUTHOR


def comment_body(pull_request: str, branch: str, head_commit: str) -> str:
    return (
        f'A commit was pushed to the branch {branch} after its pull request {pull_request} had merged.\n\n'
        f'Commit: {head_commit}\n\n'
        'This commit is not part of a merged pull request from this branch. The branch was kept. The work needs a new pull request.'
    )


def record_late_branch_push(payload: dict[str, Any], project: str) -> dict[str, Any]:
    """Comment on each work item that recorded the pull request. A pull
    request that no work item recorded is logged by the resolver and goes to
    `unclaimed.surface_late_push`, with the message's own `branch`.

    The comment's key is the pull request, the commit and the work item, not
    the message's id: every build that finds the same commit sends a message
    of its own, and all of them are one report. A further push has a new head
    commit, and so a comment of its own."""
    pull_request = payload['pull_request']
    head_commit = payload['head_commit']
    reference = store.normalize_reference(pull_request)
    work_item_ids = store.resolve_work_items_for_reference(
        pull_request, message=f'late_branch_push of {head_commit} on {payload["branch"]}',
    )

    for work_item_id in work_item_ids:
        store.append_comment(
            work_item_id, PIPELINE_FAILURE_AUTHOR, comment_body(pull_request, payload['branch'], head_commit),
            source_message_id=f'late-push:{reference}:{head_commit}:{work_item_id}',
        )
    if not work_item_ids:
        unclaimed.surface_late_push(pull_request, payload['branch'], head_commit, project)
    return {'workItemIds': work_item_ids}
