"""
delivery-monitoring.md REQ-08: a failure or a deployment whose pull request no
work item recorded is a comment on the item that the branch names, or a row of
the project's activity.

Both messages are driven through `command_consumer.handle_command`, the path
that the gateway's relay reaches.
"""

from __future__ import annotations

import json
import uuid

import pytest

from workitems import beta_deployment, registry, store
from workitems.command_consumer import handle_command
from workitems.envelope import Kind, build_envelope
from workitems.models import (
    BetaDeploymentRecord, ProjectActivity, WorkItem, WorkItemArtifact, WorkItemComment, WorkItemHistory,
)
from workitems.unclaimed import item_named_by_branch

PROJECT = 'test-project'
PR_URL = 'https://github.com/example/app/pull/7'
SECOND_PR_URL = 'https://github.com/example/app/pull/8'
BUILD_URL = 'https://ci.test/job/dev/47/'

FAILURE, DEPLOYMENT = 'failure', 'deployment'
BOTH = pytest.mark.parametrize('event', [FAILURE, DEPLOYMENT])


def make_item(*pull_requests, project=PROJECT, external_key=None, item_id=None):
    item_id = item_id or uuid.uuid4()
    store.create_work_item({'id': item_id, 'project': project, 'type': 'task', 'displayName': 'A task',
                            'externalKey': external_key})
    for url in pull_requests:
        store.attach_artifact(item_id, 'pull_request', url)
    return item_id


def message(event, *, source='gw-1', pull_requests=(PR_URL,), **fields):
    payload = {'sourceMessageId': source, 'pull_requests': list(pull_requests), 'build_url': BUILD_URL}
    if event == FAILURE:
        payload.update(command='recordPipelineFailure', type='pipeline_retry', build_number='47',
                       failed_stage='Test', failure_text='Pipeline failed.')
    else:
        payload.update(command='recordBetaDeployment', type='beta_deployed', deployed_sha='deadbeef',
                       build_identifier='app-deadbee-47')
    return build_envelope(Kind.WORK_ITEM_COMMAND, PROJECT, payload={**payload, **fields})


def rows():
    return [row.detail for row in ProjectActivity.objects.order_by('occurred_at')]


def comments(item_id):
    return list(WorkItemComment.objects.filter(work_item_id=item_id).order_by('created_at'))


def retries(redis_client):
    return [json.loads(entry['data'])['payload']
            for _, entry in redis_client.xrange(registry.gateway_stream_name(PROJECT))]


def state():
    """What a branch name may not change."""
    return (list(WorkItem.objects.order_by('id').values()), list(WorkItemArtifact.objects.order_by('id').values()),
            list(WorkItemHistory.objects.order_by('id').values()))


# --------------------------------------------------------- no item is named

@BOTH
def test_an_unclaimed_reference_writes_one_row_and_none_when_delivered_again(clean_db, redis_client, event):
    make_item()
    before = state()
    handle_command(message(event))
    handle_command(message(event))

    [row] = ProjectActivity.objects.all()
    assert (row.project, row.kind) == (PROJECT, 'delivery-unattributed')
    assert row.source_message_id == f'delivery-unclaimed:gw-1:{PR_URL}'
    assert row.detail == {'reference': PR_URL, 'branch': None, 'event': event, 'build_url': BUILD_URL,
                          'failed_stage': 'Test' if event == FAILURE else None}
    assert WorkItemComment.objects.count() == 0
    assert retries(redis_client) == []
    assert state() == before


def test_a_row_holds_null_for_what_the_message_does_not_say(clean_db, redis_client):
    handle_command(message(FAILURE, failed_stage=None, build_url=None))
    [detail] = rows()
    assert detail['failed_stage'] is None and detail['build_url'] is None


def test_the_key_is_the_normalized_reference(clean_db, redis_client):
    handle_command(message(FAILURE, pull_requests=['https://GitHub.com/Example/App/pull/7/', PR_URL]))
    assert ProjectActivity.objects.get().source_message_id == f'delivery-unclaimed:gw-1:{PR_URL}'


def test_a_bare_commit_writes_a_row(clean_db):
    handle_command(message(DEPLOYMENT, pull_requests=['0123abc'], branches={PR_URL: 'feature/x'}))
    [detail] = rows()
    assert (detail['reference'], detail['branch']) == ('0123abc', None)


@BOTH
@pytest.mark.parametrize('branches', [None, 'text', ['feature/x'], {PR_URL: None}, {SECOND_PR_URL: 'feature/x'}],
                         ids=str)
def test_a_message_that_gives_no_branch_for_the_reference_writes_a_row(clean_db, redis_client, event, branches):
    handle_command(message(event, branches=branches))
    [detail] = rows()
    assert detail['branch'] is None


# ------------------------------------------------------ the branch names one

@BOTH
@pytest.mark.parametrize('named_by', ['id', 'external key'])
def test_the_item_that_the_branch_names_gets_one_comment_and_nothing_else(clean_db, redis_client, event, named_by):
    item_id = make_item(external_key='ABC-12')
    branch = f'feature/{item_id if named_by == "id" else "ABC-12"}-add-login'
    before = state()
    fields = {'branches': {'https://GitHub.com/Example/App/pull/7/': branch}}
    handle_command(message(event, **fields))
    handle_command(message(event, **fields))

    [comment] = comments(item_id)
    assert comment.author == 'system'
    assert comment.source_message_id == f'delivery-unclaimed:gw-1:{PR_URL}'
    happened, stage = {
        FAILURE: ('A build that contains this pull request failed.', 'Failed stage: Test\n'),
        DEPLOYMENT: ('This pull request was deployed to beta.', ''),
    }[event]
    assert comment.body == (
        f'{happened}\n\nPull request: {PR_URL}\nBranch: {branch}\n{stage}Build log: {BUILD_URL}\n\n'
        'This work item had not recorded the pull request. It gets this comment because the branch names it. '
        'Its status was not changed, and nobody was dispatched for it. A person decides what happens next.'
    )
    assert state() == before
    assert rows() == []
    assert retries(redis_client) == []


def test_an_id_of_an_item_in_another_project_writes_a_row(clean_db, redis_client):
    other = make_item(project='other-project', external_key='ABC-12')
    for number, reference in enumerate([other, 'ABC-12']):
        handle_command(message(FAILURE, source=f'gw-{number}', branches={PR_URL: f'feature/{reference}-x'}))

    assert comments(other) == []
    assert [detail['branch'] for detail in rows()] == [f'feature/{other}-x', 'feature/ABC-12-x']


def test_a_longer_key_never_matches_a_shorter_one(clean_db, redis_client):
    item_id = make_item(external_key='ABC-1')
    handle_command(message(FAILURE, branches={PR_URL: 'feature/ABC-12-x'}))
    assert comments(item_id) == []
    assert len(rows()) == 1


def test_the_branch_rule(clean_db):
    short, long = make_item(external_key='ABC-1'), make_item(external_key='ABC-1-2')
    by_id = make_item()
    for branch, expected in {
        'feature/ABC-1': short, 'feature/ABC-1-x': short, 'fix/ABC-1-3': short,
        'feature/ABC-1-2': long, 'feature/ABC-1-2-x': long, 'feature/ABC-1-20': short,
        f'feature/{by_id}': by_id, f'feature/{str(by_id).upper()}-x': by_id,
        'ABC-1-x': None, str(by_id): None, 'feature/x/ABC-1': None, 'feature/ABC-1_x': None, 'feature/ABC': None,
        f'feature/{by_id}x': None, f'feature/{by_id.hex}-x': None, 'feature/': None, 'feature/--': None,
        '': None, None: None,
    }.items():
        item = item_named_by_branch(branch, PROJECT)
        assert (item and item.id) == expected, branch


# ------------------------------------------------------------ mixed, marked

@BOTH
def test_a_claimed_and_an_unclaimed_reference_each_follow_their_own_rule(clean_db, redis_client, event):
    claimed, named = make_item(PR_URL), make_item(external_key='ABC-12')
    third = 'https://github.com/example/app/pull/9'
    handle_command(message(event, pull_requests=[third, SECOND_PR_URL, PR_URL],
                           branches={PR_URL: 'feature/ABC-12-x', SECOND_PR_URL: 'feature/ABC-12-y', third: 'main'}))

    [own] = comments(claimed)
    assert own.author == 'jenkins' and own.source_message_id == f'gw-1:{claimed}'
    [by_branch] = comments(named)
    assert SECOND_PR_URL in by_branch.body and PR_URL not in by_branch.body
    assert store.get_work_item(named).status == 'proposed'
    [detail] = rows()
    assert (detail['reference'], detail['branch']) == (third, 'main')
    if event == FAILURE:
        assert [retry['workItemId'] for retry in retries(redis_client)] == [str(claimed)]
    else:
        assert store.get_work_item(claimed).status == 'in-review'
        assert BetaDeploymentRecord.objects.get().work_item_ids == [str(claimed)]


def test_a_deployment_that_stopped_before_its_record_is_finished_without_a_repeat(clean_db, monkeypatch):
    item_id = make_item(external_key='ABC-12')
    envelope = message(DEPLOYMENT, pull_requests=[PR_URL, SECOND_PR_URL], branches={PR_URL: 'feature/ABC-12-x'})
    real, calls = beta_deployment.unclaimed.activity.record_activity, []

    def stop_once(*args):
        calls.append(args)
        if len(calls) == 1:
            raise RuntimeError('stopped')
        return real(*args)

    monkeypatch.setattr(beta_deployment.unclaimed.activity, 'record_activity', stop_once)
    with pytest.raises(RuntimeError):
        handle_command(envelope)
    assert BetaDeploymentRecord.objects.count() == 0 and len(comments(item_id)) == 1

    handle_command(envelope)
    assert BetaDeploymentRecord.objects.count() == 1
    assert len(comments(item_id)) == 1 and len(rows()) == 1


def test_an_unclaimed_infrastructure_failure_is_surfaced_and_publishes_no_retry(clean_db, redis_client):
    item_id = make_item(external_key='ABC-12')
    handle_command(message(FAILURE, pull_requests=[PR_URL, SECOND_PR_URL], infrastructure=True,
                           failed_stage='Resolve', branches={PR_URL: 'feature/ABC-12-x'}))

    [comment] = comments(item_id)
    assert comment.body.startswith('The CI infrastructure failed during a build of this pull request.')
    assert 'The build will not be started again by itself.' in comment.body
    assert f'Pull request: {PR_URL}' in comment.body and 'Failed stage: Resolve' in comment.body
    [detail] = rows()
    assert (detail['reference'], detail['event'], detail['failed_stage']) == (SECOND_PR_URL, 'failure', 'Resolve')
    assert retries(redis_client) == []
