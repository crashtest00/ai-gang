"""
repository-hygiene.md REQ-04 — Core's half of the late push report: one system
comment on each work item that recorded the pull request, once for each commit,
and nothing else. A pull request that no work item recorded follows
delivery-monitoring.md REQ-08: one comment on the item that the branch names, or
one row of the project's activity.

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
from workitems.models import OutboxEvent, ProjectActivity, WorkItem, WorkItemComment

PROJECT = 'test-project'
OTHER_PROJECT = 'other-project'
PR_URL = 'https://github.com/example/app/pull/7'
SECOND_PR_URL = 'https://github.com/example/app/pull/8'
BRANCH = 'feature/a'
COMMIT = '0123456789abcdef0123456789abcdef01234567'
SECOND_COMMIT = 'fedcba9876543210fedcba9876543210fedcba98'


def make_item(*pull_requests, display_name='A delivered task', project=PROJECT, external_key=None):
    item_id = uuid.uuid4()
    store.create_work_item({'id': item_id, 'project': project, 'type': 'task', 'displayName': display_name,
                            'externalKey': external_key})
    for url in pull_requests:
        store.attach_artifact(item_id, 'pull_request', url)
    return item_id


def report(*, pull_request=PR_URL, head_commit=COMMIT, branch=BRANCH, project=PROJECT):
    """One message of one build: each has its own gateway message id, and
    each relay of it a command id of its own."""
    return build_envelope(Kind.WORK_ITEM_COMMAND, project, payload={
        'command': 'recordLateBranchPush', 'actor': 'jenkins', 'sourceMessageId': str(uuid.uuid4()),
        'type': 'late_branch_push', 'pull_request': pull_request, 'branch': branch, 'head_commit': head_commit,
    })


def comments(item_id):
    return list(WorkItemComment.objects.filter(work_item_id=item_id).order_by('created_at'))


def rows(project=PROJECT):
    return [(row.kind, row.detail)
            for row in ProjectActivity.objects.filter(project=project).order_by('occurred_at')]


def unclaimed_detail(*, head_commit=COMMIT, branch=BRANCH):
    return {'reference': PR_URL, 'branch': branch, 'event': 'late-push', 'head_commit': head_commit,
            'build_url': None, 'failed_stage': None}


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
        'This commit is not part of a merged pull request from this branch. The branch was kept. '
        'The work needs a new pull request.'
    )
    assert WorkItem.objects.filter(id=item_id).values().get() == before, 'no status moves'
    # The event of the comment itself, which ScrumMaster's dispatch consumer
    # ignores (services/scrummaster/src/dispatchConsumer.js).
    assert list(OutboxEvent.objects.exclude(id__in=earlier).values_list('event_type', flat=True)) == \
        ['work_item.comment_added']
    assert redis_client.keys('*') == [], 'and nothing is published'
    assert rows() == [], 'and no activity row'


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


# ------------------------------------- no work item recorded the pull request
# delivery-monitoring.md REQ-08, as for any other unclaimed reference.

def test_a_branch_that_names_an_item_gives_it_one_comment_and_no_row(clean_db, redis_client, caplog):
    item_id = make_item(SECOND_PR_URL, external_key='KEY-1')
    WorkItem.objects.filter(id=item_id).update(status='done')
    before = WorkItem.objects.filter(id=item_id).values().get()
    branch = 'feature/KEY-1-a-slug'

    with caplog.at_level(logging.INFO, logger='workitems'):
        assert handle_command(report(branch=branch)) == {'workItemIds': []}

    [comment] = comments(item_id)
    assert comment.author == 'system'
    assert comment.body == (
        'A commit was pushed to the branch after its pull request had merged.\n\n'
        f'Pull request: {PR_URL}\n'
        f'Branch: {branch}\n'
        f'Commit: {COMMIT}\n\n'
        'This work item had not recorded the pull request. It gets this comment because the branch names it. '
        'Its status was not changed, and nobody was dispatched for it. A person decides what happens next.'
    )
    assert 'failed' not in comment.body and 'Build log' not in comment.body and 'stage' not in comment.body
    assert WorkItem.objects.filter(id=item_id).values().get() == before, 'no status moves'
    assert rows() == []
    assert redis_client.keys('*') == [], 'nobody is dispatched'
    # The resolver's error line stays.
    [record] = [r for r in caplog.records if PR_URL in r.getMessage()]
    assert record.levelno == logging.ERROR
    assert COMMIT in record.getMessage()


def test_a_branch_that_names_nothing_gives_one_row_of_the_projects_activity(clean_db, redis_client, caplog):
    item_id = make_item(SECOND_PR_URL)
    before = WorkItem.objects.filter(id=item_id).values().get()
    with caplog.at_level(logging.INFO, logger='workitems'):
        assert handle_command(report()) == {'workItemIds': []}

    assert rows() == [('delivery-unattributed', unclaimed_detail())]
    assert comments(item_id) == []
    assert WorkItem.objects.filter(id=item_id).values().get() == before
    assert redis_client.keys('*') == []
    [record] = [r for r in caplog.records if PR_URL in r.getMessage()]
    assert record.levelno == logging.ERROR


def test_the_same_commit_reported_with_new_message_ids_adds_nothing_and_a_second_commit_adds_one(clean_db):
    named = make_item(external_key='KEY-1')
    for _ in range(3):
        handle_command(report())
        handle_command(report(pull_request='https://GitHub.com/Example/App/pull/7/'))
        handle_command(report(branch='feature/KEY-1'))
    assert rows() == [('delivery-unattributed', unclaimed_detail())]
    assert len(comments(named)) == 1

    handle_command(report(head_commit=SECOND_COMMIT))
    handle_command(report(head_commit=SECOND_COMMIT))
    handle_command(report(head_commit=SECOND_COMMIT, branch='feature/KEY-1'))
    assert rows() == [('delivery-unattributed', unclaimed_detail()),
                      ('delivery-unattributed', unclaimed_detail(head_commit=SECOND_COMMIT))]
    first, second = comments(named)
    assert COMMIT in first.body
    assert SECOND_COMMIT in second.body


def test_an_item_of_another_project_that_the_branch_names_gets_nothing(clean_db):
    elsewhere = make_item(project=OTHER_PROJECT, external_key='KEY-1')
    handle_command(report(branch='feature/KEY-1'))
    assert comments(elsewhere) == []
    assert rows() == [('delivery-unattributed', unclaimed_detail(branch='feature/KEY-1'))]
    assert rows(OTHER_PROJECT) == []


def test_two_projects_never_share_a_key(clean_db):
    handle_command(report())
    handle_command(report(project=OTHER_PROJECT))
    assert rows() == [('delivery-unattributed', unclaimed_detail())]
    assert rows(OTHER_PROJECT) == [('delivery-unattributed', unclaimed_detail())]


def test_a_recorded_pull_request_writes_no_row_and_no_second_comment(clean_db):
    """The branch names an item too, and it has recorded the pull request."""
    item_id = make_item(PR_URL, external_key='KEY-1')
    handle_command(report(branch='feature/KEY-1'))
    assert len(comments(item_id)) == 1
    assert comments(item_id)[0].author == 'jenkins'
    assert ProjectActivity.objects.count() == 0


def test_the_message_archive_does_not_take_the_report_for_a2a_content():
    assert _is_non_a2a_gateway_branch({'payload': {'type': 'late_branch_push', 'pull_request': PR_URL}})
