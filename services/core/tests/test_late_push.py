"""
repository-hygiene.md REQ-04 — Core's half of the late push report: one system
comment on each work item that recorded the pull request, once for each commit,
and nothing else.

The command is driven through `command_consumer.handle_command`, the path that
the gateway's relay reaches. That the pipeline sends the message, and that
ScrumMaster relays it, are tested in jenkins/test/late-push.test.js and
services/scrummaster/src/gateway.test.js.
"""

from __future__ import annotations

import logging
import uuid

import pytest

from workitems import store
from workitems.a2a_archive import _is_non_a2a_gateway_branch
from workitems.command_consumer import handle_command
from workitems.envelope import Kind, build_envelope
from workitems.models import OutboxEvent, WorkItem, WorkItemComment

PROJECT = 'test-project'
PR_URL = 'https://github.com/example/app/pull/7'
SECOND_PR_URL = 'https://github.com/example/app/pull/8'
BRANCH = 'feature/a'
COMMIT = '0123456789abcdef0123456789abcdef01234567'
SECOND_COMMIT = 'fedcba9876543210fedcba9876543210fedcba98'


def make_item(*pull_requests, display_name='A delivered task'):
    item_id = uuid.uuid4()
    store.create_work_item({'id': item_id, 'project': PROJECT, 'type': 'task', 'displayName': display_name})
    for url in pull_requests:
        store.attach_artifact(item_id, 'pull_request', url)
    return item_id


def report(*, pull_request=PR_URL, head_commit=COMMIT):
    """One message of one build: each has its own gateway message id, and
    each relay of it a command id of its own."""
    return build_envelope(Kind.WORK_ITEM_COMMAND, PROJECT, payload={
        'command': 'recordLateBranchPush', 'actor': 'jenkins', 'sourceMessageId': str(uuid.uuid4()),
        'type': 'late_branch_push', 'pull_request': pull_request, 'branch': BRANCH, 'head_commit': head_commit,
    })


def comments(item_id):
    return list(WorkItemComment.objects.filter(work_item_id=item_id).order_by('created_at'))


@pytest.mark.parametrize('status', ['in-progress', 'done'])
def test_a_late_push_gives_one_comment_and_changes_nothing_else(clean_db, redis_client, status):
    item_id = make_item(PR_URL)
    WorkItem.objects.filter(id=item_id).update(status=status)
    before = WorkItem.objects.filter(id=item_id).values().get()
    earlier = list(OutboxEvent.objects.values_list('id', flat=True))

    result = handle_command(report())

    assert result == {'workItemIds': [str(item_id)]}
    [comment] = comments(item_id)
    assert comment.author == 'jenkins'
    assert comment.body == (
        f'A commit was pushed to the branch {BRANCH} after its pull request {PR_URL} had merged.\n\n'
        f'Commit: {COMMIT}\n\n'
        'This commit is not on dev. The branch was kept. The work needs a new pull request.'
    )
    assert WorkItem.objects.filter(id=item_id).values().get() == before, 'no status moves'
    # The event of the comment itself, which ScrumMaster's dispatch consumer
    # ignores (services/scrummaster/src/dispatchConsumer.js).
    assert list(OutboxEvent.objects.exclude(id__in=earlier).values_list('event_type', flat=True)) == \
        ['work_item.comment_added']
    assert redis_client.keys('*') == [], 'and nothing is published'


def test_one_commit_gives_one_comment_however_often_it_is_reported(clean_db):
    """Three integration builds, two builds of the branch, and a message that
    is delivered twice."""
    item_id = make_item(PR_URL)
    for _ in range(5):
        handle_command(report())
    twice = report()
    handle_command(twice)
    handle_command(twice)
    assert len(comments(item_id)) == 1

    handle_command(report(head_commit=SECOND_COMMIT))
    first, second = comments(item_id)
    assert COMMIT in first.body
    assert SECOND_COMMIT in second.body


def test_the_key_reads_two_spellings_of_one_pull_request_as_one(clean_db):
    item_id = make_item(PR_URL)
    handle_command(report())
    handle_command(report(pull_request='https://GitHub.com/Example/App/pull/7/'))
    [comment] = comments(item_id)
    assert comment.source_message_id == f'late-push:{PR_URL}:{COMMIT}:{item_id}'


def test_each_work_item_that_recorded_the_pull_request_gets_a_comment_and_no_other_item_does(clean_db):
    first, second = make_item(PR_URL), make_item(PR_URL)
    other = make_item(SECOND_PR_URL)
    handle_command(report())
    assert [len(comments(i)) for i in (first, second, other)] == [1, 1, 0]


def test_a_push_after_two_merges_is_a_comment_that_names_the_second_pull_request(clean_db):
    item_id = make_item(PR_URL, SECOND_PR_URL)
    handle_command(report(pull_request=SECOND_PR_URL))
    [comment] = comments(item_id)
    assert SECOND_PR_URL in comment.body
    assert PR_URL not in comment.body


def test_a_pull_request_that_no_work_item_recorded_is_logged_and_nothing_more(clean_db, redis_client, caplog):
    item_id = make_item(SECOND_PR_URL)
    with caplog.at_level(logging.INFO, logger='workitems'):
        assert handle_command(report()) == {'workItemIds': []}
    [record] = [r for r in caplog.records if PR_URL in r.getMessage()]
    assert record.levelno == logging.ERROR
    assert COMMIT in record.getMessage()
    assert comments(item_id) == []
    assert redis_client.keys('*') == []


def test_the_message_archive_does_not_take_the_report_for_a2a_content():
    assert _is_non_a2a_gateway_branch({'payload': {'type': 'late_branch_push', 'pull_request': PR_URL}})
