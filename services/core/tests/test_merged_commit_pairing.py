"""
record-graph.md REQ-05 (Core half) — a merged pull request is paired with the
commit its merge produced, from the `beta_deployed` event's `merged_commits`.

Driven through `command_consumer.handle_command` with a `recordBetaDeployment`
envelope (the real dispatch path the gateway relays), read back through the
real HTTP routes of Core's three delivery-artifact reads. Nothing here calls
`store.pair_merged_commits` directly (Gate 1).
"""

from __future__ import annotations

import uuid

import pytest
from django.db import connection
from django.test import Client

from workitems import store
from workitems.command_consumer import handle_command
from workitems.envelope import Kind, build_envelope
from workitems.models import BetaDeploymentRecord, OutboxEvent, WorkItemArtifact

PROJECT = 'pairing-project'
PR_URL = 'https://github.com/crashtest00/vertair/pull/231'
PR_URL_OTHER = 'https://github.com/crashtest00/vertair/pull/232'
SHA = 'a' * 40
SHA_OTHER = 'b' * 40


def make_item(project=PROJECT):
    item_id = uuid.uuid4()
    store.create_work_item({'id': item_id, 'project': project, 'type': 'task', 'displayName': 'A delivered task',
                            'status': 'proposed'})
    return item_id


def deploy(source_message_id, *, merged='absent', prs=(PR_URL,), sha=SHA, build='build-1'):
    payload = {
        'command': 'recordBetaDeployment', 'sourceMessageId': source_message_id,
        'type': 'beta_deployed', 'pull_requests': list(prs),
        'deployed_sha': sha, 'build_identifier': build,
        'build_url': 'https://ci.test/job/dev/1/', 'beta_url': 'https://app.beta.example.com',
    }
    if merged != 'absent':
        payload['merged_commits'] = merged
    handle_command(build_envelope(Kind.WORK_ITEM_COMMAND, PROJECT, payload=payload))


def commit_rows(item_id):
    return list(WorkItemArtifact.objects.filter(work_item_id=item_id, artifact_type='commit'))


def get_json(path, **params):
    response = Client().get(path, params)
    assert response.status_code == 200, response.content
    return response.json()


def enumerate_all(path, key):
    records, cursor = [], None
    while True:
        body = get_json(path, limit=50, **({'cursor': cursor} if cursor else {}))
        records.extend(body[key])
        cursor = body['nextCursor']
        if not body['hasMore']:
            return records


def test_a_merged_commit_is_paired_with_its_pull_request_on_the_work_item(clean_db):
    item_id = make_item()
    store.attach_artifact(item_id, 'pull_request', PR_URL)

    deploy('gw-1', merged=[{'sha': SHA, 'pull_request': PR_URL}])

    rows = commit_rows(item_id)
    assert [(r.reference, r.pull_request_ref) for r in rows] == [(SHA, PR_URL)]


def test_the_pairing_goes_on_every_work_item_the_pull_request_resolves_to(clean_db):
    first, second = make_item(), make_item()
    store.attach_artifact(first, 'pull_request', PR_URL)
    store.attach_artifact(second, 'pull_request', PR_URL)

    deploy('gw-1', merged=[{'sha': SHA, 'pull_request': PR_URL}])

    for item_id in (first, second):
        assert [(r.reference, r.pull_request_ref) for r in commit_rows(item_id)] == [(SHA, PR_URL)]


def test_the_reference_is_the_normalized_pull_request_and_the_hash_is_not_altered(clean_db):
    item_id = make_item()
    store.attach_artifact(item_id, 'pull_request', PR_URL)

    deploy('gw-1', merged=[{'sha': SHA, 'pull_request': 'https://GitHub.com/CrashTest00/Vertair/pull/231/'}])

    assert [(r.reference, r.pull_request_ref) for r in commit_rows(item_id)] == [(SHA, PR_URL)]


def test_all_three_core_reads_return_the_pull_request_reference(clean_db):
    item_id = make_item()
    store.attach_artifact(item_id, 'pull_request', PR_URL)
    deploy('gw-1', merged=[{'sha': SHA, 'pull_request': PR_URL}])

    def commit_of(artifacts):
        return [a for a in artifacts if a['artifact_type'] == 'commit']

    enumerated = [a for a in enumerate_all('/work-item-artifacts/changes', 'deliveryArtifacts')
                  if a['work_item_id'] == str(item_id)]
    work_item_enum = [w for w in enumerate_all('/work-items/changes', 'workItems') if w['id'] == str(item_id)]
    full = get_json(f'/work-items/{item_id}', full='true')

    for artifacts in (enumerated, work_item_enum[0]['artifacts'], full['artifacts']):
        (commit,) = commit_of(artifacts)
        assert commit['reference'] == SHA
        assert commit['pull_request_ref'] == PR_URL
    # the pull request's own association carries no pairing
    assert [a['pull_request_ref'] for a in full['artifacts'] if a['artifact_type'] == 'pull_request'] == [None]


def test_an_admin_added_commit_row_with_the_same_hash_gets_the_reference_set_on_it(clean_db):
    item_id = make_item()
    store.attach_artifact(item_id, 'pull_request', PR_URL)
    admin_row = store.attach_artifact(item_id, 'commit', SHA)
    cursor = get_json('/work-item-artifacts/changes', limit=50)['nextCursor']

    deploy('gw-1', merged=[{'sha': SHA, 'pull_request': PR_URL}])

    rows = commit_rows(item_id)
    assert [str(r.id) for r in rows] == [admin_row['id']], 'the existing row is updated, no second row is added'
    assert rows[0].pull_request_ref == PR_URL
    # the UPDATE reaches the enumeration's change cursor
    changed = get_json('/work-item-artifacts/changes', cursor=cursor, limit=50)['deliveryArtifacts']
    assert [(a['id'], a['pull_request_ref']) for a in changed if a['artifact_type'] == 'commit'] == \
        [(admin_row['id'], PR_URL)]


def attached_events(item_id):
    return list(OutboxEvent.objects.filter(
        work_item_id=item_id, event_type='work_item.artifact_attached').order_by('created_at'))


def test_pairing_an_existing_commit_row_writes_the_artifact_attached_event_once(clean_db):
    """Memory's record follower re-reads Core's classes only on a `work_item.*`
    event, so the pairing set on an existing row must announce itself."""
    item_id = make_item()
    store.attach_artifact(item_id, 'pull_request', PR_URL)
    admin_row = store.attach_artifact(item_id, 'commit', SHA)
    before = len(attached_events(item_id))

    deploy('gw-1', merged=[{'sha': SHA, 'pull_request': PR_URL}])

    assert commit_rows(item_id)[0].pull_request_ref == PR_URL
    events = attached_events(item_id)
    assert len(events) == before + 1
    assert events[-1].payload == {'id': admin_row['id'], 'workItemId': str(item_id), 'artifactType': 'commit',
                                  'reference': SHA, 'pullRequestRef': PR_URL}

    # a repeat with the reference already equal emits nothing (idempotence)
    deploy('gw-2', merged=[{'sha': SHA, 'pull_request': PR_URL}], build='build-2')
    assert len(attached_events(item_id)) == before + 1


def test_a_row_already_paired_keeps_its_first_pull_request(clean_db):
    item_id = make_item()
    store.attach_artifact(item_id, 'pull_request', PR_URL)
    store.attach_artifact(item_id, 'pull_request', PR_URL_OTHER)
    store.attach_artifact(item_id, 'commit', SHA, pull_request_ref=PR_URL)

    deploy('gw-1', merged=[{'sha': SHA, 'pull_request': PR_URL_OTHER}], prs=(PR_URL_OTHER,))

    assert [(r.reference, r.pull_request_ref) for r in commit_rows(item_id)] == [(SHA, PR_URL)]


def test_an_entry_with_no_pull_request_pairs_nothing(clean_db):
    item_id = make_item()
    store.attach_artifact(item_id, 'pull_request', PR_URL)

    deploy('gw-1', merged=[{'sha': SHA, 'pull_request': None}, {'sha': SHA_OTHER}])

    assert commit_rows(item_id) == []
    assert BetaDeploymentRecord.objects.filter(deployed_sha=SHA).count() == 1


@pytest.mark.parametrize('entry', [
    {'sha': 'abc123', 'pull_request': PR_URL},   # abbreviated hash
    {'sha': None, 'pull_request': PR_URL},
    'not-an-object',
])
def test_a_malformed_entry_pairs_nothing_and_does_not_fail_the_deployment(clean_db, entry):
    item_id = make_item()
    store.attach_artifact(item_id, 'pull_request', PR_URL)

    deploy('gw-1', merged=[entry])

    assert commit_rows(item_id) == []
    assert BetaDeploymentRecord.objects.filter(deployed_sha=SHA).count() == 1


def test_an_entry_whose_pull_request_no_work_item_recorded_pairs_nothing(clean_db):
    deploy('gw-1', merged=[{'sha': SHA, 'pull_request': PR_URL}])

    assert WorkItemArtifact.objects.filter(artifact_type='commit').count() == 0


# ---------------------------------------------------------------------------
# I-06 — idempotence, past Core's own dedupe
# ---------------------------------------------------------------------------

def test_the_same_event_published_again_adds_no_second_association(clean_db):
    item_id = make_item()
    store.attach_artifact(item_id, 'pull_request', PR_URL)
    merged = [{'sha': SHA, 'pull_request': PR_URL}]

    deploy('gw-1', merged=merged)
    deploy('gw-2', merged=merged)  # same (sha, build): Core's already_recorded drops it

    assert BetaDeploymentRecord.objects.filter(deployed_sha=SHA).count() == 1
    assert [(r.reference, r.pull_request_ref) for r in commit_rows(item_id)] == [(SHA, PR_URL)]


def test_the_same_merged_commits_under_a_new_build_identifier_add_no_second_association(clean_db):
    item_id = make_item()
    store.attach_artifact(item_id, 'pull_request', PR_URL)
    merged = [{'sha': SHA, 'pull_request': PR_URL}]

    deploy('gw-1', merged=merged, build='build-1')
    deploy('gw-2', merged=merged, build='build-2')  # past already_recorded: a second deployment record

    assert BetaDeploymentRecord.objects.filter(deployed_sha=SHA).count() == 2, 'the second event was not deduped'
    assert [(r.reference, r.pull_request_ref) for r in commit_rows(item_id)] == [(SHA, PR_URL)]


# ---------------------------------------------------------------------------
# An event from a pipeline that predates the field
# ---------------------------------------------------------------------------

def test_an_event_without_merged_commits_is_handled_as_at_the_pin(clean_db, caplog):
    item_id = make_item()
    store.attach_artifact(item_id, 'pull_request', PR_URL)

    with caplog.at_level('ERROR'):
        deploy('gw-1')

    assert commit_rows(item_id) == []
    assert store.get_work_item(item_id).status == 'in-review'
    assert BetaDeploymentRecord.objects.filter(deployed_sha=SHA).count() == 1
    assert [r for r in caplog.records if 'merged_commits' in r.getMessage()] == []
