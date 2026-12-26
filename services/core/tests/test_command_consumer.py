"""
Mirrors the Node reference implementation's commandConsumer.test.js (not
carried into this repository). Uses a real Redis
Streams consumer group (workitems.streams.Consumer, running on a
background thread against the real test Redis container) and a real
Postgres-backed store — no mocks for the pieces that matter, same as the
Node reference implementation's approach.
"""

from __future__ import annotations

import json
import uuid
from contextlib import contextmanager

from workitems import project_config, store
from workitems.command_consumer import create_command_consumer, handle_command
from workitems.envelope import Kind, build_envelope
from workitems.models import OutboxEvent, WorkItem, WorkItemComment, WorkItemHistory, WorkItemLink
from workitems.stream_topology import COMMAND_GROUP, command_stream_name
from workitems.streams import attempts_key, dead_letter_stream_name, publish

from tests.jira_fixture import permissive_jira  # noqa: F401 - a pytest fixture, used by name
from tests.wait_support import wait_for

PROJECT = 'test-project'


def publish_command(redis_client, payload):
    envelope = build_envelope(Kind.WORK_ITEM_COMMAND, PROJECT, payload=payload)
    return publish(redis_client, command_stream_name(PROJECT), envelope)


def test_req03_create_command_over_streams_is_durably_applied(clean_db, redis_client, redis_factory):
    item_id = uuid.uuid4()
    consumer = create_command_consumer(redis_factory, PROJECT, consumer_name='test-1')
    consumer.start()
    try:
        publish_command(redis_client, {'command': 'create', 'actor': 'tester',
                                        'input': {'id': str(item_id), 'project': PROJECT, 'type': 'task', 'displayName': 'Via Streams'}})
        wait_for(lambda: store.get_work_item(item_id) is not None,
                 expected=f'the create command to be applied — work item {item_id} readable from the store',
                 observed=lambda: f'get_work_item({item_id}) is {store.get_work_item(item_id)!r}')
    finally:
        consumer.stop()

    item = store.get_work_item(item_id)
    assert item.display_name == 'Via Streams'


def test_req03_full_command_sequence_over_streams(clean_db, redis_client, redis_factory):
    item_id = uuid.uuid4()
    consumer = create_command_consumer(redis_factory, PROJECT, consumer_name='test-2')
    consumer.start()
    try:
        publish_command(redis_client, {'command': 'create', 'actor': 'tester',
                                        'input': {'id': str(item_id), 'project': PROJECT, 'type': 'task', 'displayName': 'Seq'}})
        wait_for(lambda: store.get_work_item(item_id) is not None,
                 expected=f'the create command to be applied — work item {item_id} readable from the store',
                 observed=lambda: f'get_work_item({item_id}) is {store.get_work_item(item_id)!r}')

        publish_command(redis_client, {'command': 'assign', 'actor': 'tester', 'workItemId': str(item_id), 'agentId': 'backend-agent'})
        wait_for(lambda: store.get_work_item(item_id).assignee_agent_id == 'backend-agent',
                 expected="the assign command to be applied — assignee_agent_id 'backend-agent'",
                 observed=lambda: f'assignee_agent_id is {store.get_work_item(item_id).assignee_agent_id!r}')

        publish_command(redis_client, {'command': 'transitionStatus', 'actor': 'tester', 'workItemId': str(item_id), 'status': 'in-progress'})
        wait_for(lambda: store.get_work_item(item_id).status == 'in-progress',
                 expected="the transitionStatus command to be applied — status 'in-progress'",
                 observed=lambda: f'status is {store.get_work_item(item_id).status!r}')

        publish_command(redis_client, {'command': 'attachArtifact', 'actor': 'tester', 'workItemId': str(item_id),
                                        'artifactType': 'commit', 'reference': 'sha1'})
        publish_command(redis_client, {'command': 'appendComment', 'actor': 'tester', 'workItemId': str(item_id),
                                        'author': 'backend-agent', 'body': 'done'})

        wait_for(lambda: WorkItemComment.objects.filter(work_item_id=item_id).count() == 1,
                 expected='the appendComment command to be applied — exactly 1 comment on the work item',
                 observed=lambda: f'{WorkItemComment.objects.filter(work_item_id=item_id).count()} comment(s)')
    finally:
        consumer.stop()


def test_req03_unknown_command_is_dead_lettered(clean_db, redis_client, redis_factory):
    consumer = create_command_consumer(redis_factory, PROJECT, consumer_name='test-3')
    consumer.start()
    try:
        publish_command(redis_client, {'command': 'not-a-real-command'})
        wait_for(lambda: redis_client.xlen(dead_letter_stream_name(command_stream_name(PROJECT))) == 1,
                 expected='the unknown command to be dead-lettered — 1 entry on the dead-letter stream',
                 observed=lambda: f'{redis_client.xlen(dead_letter_stream_name(command_stream_name(PROJECT)))} dead-letter entry/entries')
    finally:
        consumer.stop()


def test_status_change_against_jira_mode_project_is_pushed_to_jira_and_not_recorded(
        clean_db, redis_client, redis_factory, permissive_jira):
    """canonical-delivery-state.md REQ-09 — this command used to be
    dead-lettered as WRITE_GATE_REJECTED, which is what "Jira mode is off"
    meant in v5.1. From v5.2 the router PUSHES a machine write: the
    equivalent Jira write is made, nothing is recorded, the command is
    acknowledged rather than dead-lettered, and the canonical status moves
    only when Jira's webhook returns.

    Driven through the real command consumer against the fixture Jira API —
    the enforcement point, not `store.transition_status` directly."""
    item_id = uuid.uuid4()
    store.create_work_item({'id': item_id, 'project': PROJECT, 'type': 'task',
                             'displayName': 'Gated', 'externalKey': 'TP-900'})
    project_config.set_mode(PROJECT, 'jira')

    transitions = []
    permissive_jira.routes[('GET', '/rest/api/3/issue/TP-900/transitions')] = \
        lambda query, body: (200, {'transitions': [{'id': '31', 'to': {'name': 'In Progress'}}]})

    def post_transition(query, body):
        transitions.append(body)
        return 200, None

    permissive_jira.routes[('POST', '/rest/api/3/issue/TP-900/transitions')] = post_transition

    consumer = create_command_consumer(redis_factory, PROJECT, consumer_name='test-4')
    consumer.start()
    try:
        publish_command(redis_client, {'command': 'transitionStatus', 'actor': 'tester', 'workItemId': str(item_id), 'status': 'in-progress'})
        wait_for(lambda: len(transitions) == 1,
                 expected='the equivalent Jira transition to have been posted',
                 observed=lambda: f'{len(transitions)} transition(s) posted')
    finally:
        consumer.stop()
        project_config.revert_to_local(PROJECT)

    assert transitions == [{'transition': {'id': '31'}}]
    assert redis_client.xlen(dead_letter_stream_name(command_stream_name(PROJECT))) == 0, \
        'a pushed write is not a rejection'
    item = store.get_work_item(item_id)
    assert item.status == 'proposed', 'nothing is recorded until Jira\'s webhook returns'


def test_a_redelivered_routed_command_makes_no_second_jira_write(
        clean_db, redis_client, redis_factory, permissive_jira):
    """REQ-09 step 5 — `handle_command` passes the envelope's `messageId`
    to every routed handler as its `completion_key`, and the writer records
    each step after the call succeeds, so a command redelivered under the
    same `messageId` skips the step that is already done."""
    item_id = uuid.uuid4()
    store.create_work_item({'id': item_id, 'project': PROJECT, 'type': 'task',
                             'displayName': 'Gated', 'externalKey': 'TP-901'})
    project_config.set_mode(PROJECT, 'jira')

    posted = []
    permissive_jira.routes[('GET', '/rest/api/3/issue/TP-901/transitions')] = \
        lambda query, body: (200, {'transitions': [{'id': '31', 'to': {'name': 'In Progress'}}]})
    permissive_jira.routes[('POST', '/rest/api/3/issue/TP-901/transitions')] = \
        lambda query, body: (posted.append(body), (200, None))[1]

    envelope = build_envelope(Kind.WORK_ITEM_COMMAND, PROJECT, payload={
        'command': 'transitionStatus', 'actor': 'tester', 'workItemId': str(item_id), 'status': 'in-progress',
    })
    try:
        handle_command(envelope)
        handle_command(envelope)  # redelivery of the SAME messageId.
    finally:
        project_config.revert_to_local(PROJECT)

    assert len(posted) == 1, 'the completed step is skipped on redelivery'


def test_release_candidate_cut_against_dirty_queue_is_dead_lettered(
        clean_db, redis_client, redis_factory, permissive_jira):  # noqa: F811
    """A Jira-mode project keeps its gate at the request (Release in Vertair
    REQ-03). A store.ReleaseGateError is a
    well-formed rejection (a dirty beta queue, not a transient failure), so
    a candidate-cut command arriving over Streams must be dead-lettered
    immediately rather than retried, same as the write-gate rejection
    above."""
    release_id = uuid.uuid4()
    outstanding_id = uuid.uuid4()
    story_detail = {'behavior': 'b', 'acceptanceCriteria': 'ac', 'constraints': 'c', 'edgeCases': 'e', 'outOfScope': 'oos'}
    store.create_work_item({'id': release_id, 'project': PROJECT, 'type': 'release', 'displayName': 'Release',
                             'externalKey': 'TP-1'})
    store.create_work_item({'id': outstanding_id, 'project': PROJECT, 'type': 'story', 'displayName': 'Outstanding',
                             'status': 'in-review', 'storyDetail': story_detail, 'externalKey': 'TP-2'})
    project_config.set_mode(PROJECT, 'jira')

    consumer = create_command_consumer(redis_factory, PROJECT, consumer_name='test-release-1')
    consumer.start()
    try:
        publish_command(redis_client, {'command': 'transitionStatus', 'actor': 'tester',
                                        'workItemId': str(release_id), 'status': 'in-progress'})
        wait_for(lambda: redis_client.xlen(dead_letter_stream_name(command_stream_name(PROJECT))) == 1,
                 expected='the release-gate rejection to be dead-lettered — 1 entry on the dead-letter stream',
                 observed=lambda: f'{redis_client.xlen(dead_letter_stream_name(command_stream_name(PROJECT)))} dead-letter entry/entries')
    finally:
        consumer.stop()

    item = store.get_work_item(release_id)
    assert item.status == 'proposed', 'the rejected candidate cut must never have been applied'


# ---------------------------------------------------------------------------
# refinement-blockers-and-write-sets.md REQ-06, REQ-07, REQ-08 — over the real
# stream, the real consumer and the real database.
# ---------------------------------------------------------------------------


def _parent():
    parent_id = str(uuid.uuid4())
    store.create_work_item({'id': parent_id, 'project': PROJECT, 'type': 'task', 'displayName': 'Parent'})
    return parent_id


def _entry(blocked_by=None, **fields):
    entry = {'id': str(uuid.uuid4()), 'displayName': 'Subtask', 'description': 'x\n\n## Acceptance Criteria\n- x',
             'agent': 'backend-agent', **fields}
    if blocked_by is not None:
        entry['Blocked By'] = blocked_by
    return entry


def _decomposition(parent_id, *subtasks):
    return build_envelope(Kind.WORK_ITEM_COMMAND, PROJECT, payload={
        'command': 'materializeDecomposition', 'actor': 'refinement-agent',
        'message': {'parentWorkItemId': parent_id, 'subtasks': list(subtasks)},
    })


def _send(redis_client, envelope):
    return publish(redis_client, command_stream_name(PROJECT), envelope)['entryId']


@contextmanager
def _running_consumer(redis_factory, *, retries=False):
    """The consumer `run_command_consumer` runs, started. `retries` shortens
    only its two retry intervals (10 minutes and 1 minute)."""
    consumer = create_command_consumer(redis_factory, PROJECT, consumer_name=f'test-{uuid.uuid4()}')
    if retries:
        consumer.retry_delay_ms = 1000
        consumer.reclaim_interval_ms = 250
    consumer.start()
    try:
        yield consumer
    finally:
        consumer.stop()


def _drain(redis_client):
    """Returns once every command published so far has been processed: the
    consumer reads in order, so a marker command applied last proves it."""
    marker = uuid.uuid4()
    publish_command(redis_client, {'command': 'create', 'actor': 'tester', 'input': {
        'id': str(marker), 'project': PROJECT, 'type': 'task', 'displayName': 'marker'}})
    wait_for(lambda: store.get_work_item(marker) is not None, expected='the marker command to be applied')


def _dead(redis_client):
    """The command stream's dead letters, oldest first."""
    entries = redis_client.xrange(dead_letter_stream_name(command_stream_name(PROJECT)))
    return [json.loads(fields.get('data') or fields[b'data']) for _id, fields in entries]


def _attempts(redis_client, entry_id):
    value = redis_client.hget(attempts_key(command_stream_name(PROJECT), COMMAND_GROUP), entry_id)
    return int(value) if value else 0


def _comments(parent_id):
    return list(WorkItemComment.objects.filter(work_item_id=parent_id).values_list('body', flat=True))


def _links(dependent_id):
    return {str(b) for b in WorkItemLink.objects.filter(to_work_item_id=dependent_id, link_type='blocks')
            .values_list('from_work_item_id', flat=True)}


def _wait_dead(redis_client, timeout_s=5.0):
    wait_for(lambda: len(_dead(redis_client)) == 1, timeout_s=timeout_s,
             expected='one dead letter', observed=lambda: _dead(redis_client))


def test_rb_req06_two_commands_link_the_second_subtask_and_it_becomes_ready(clean_db, redis_client, redis_factory):
    parent_id = _parent()
    backend = _entry(writesFiles=['src/api/'], writesServices=['database'])
    frontend = _entry([backend['id']], writesFiles=['src/ui/App.tsx'])
    with _running_consumer(redis_factory):
        _send(redis_client, _decomposition(parent_id, backend))
        _send(redis_client, _decomposition(parent_id, frontend))
        _drain(redis_client)

        first, second = store.get_work_item(backend['id']), store.get_work_item(frontend['id'])
        assert (first.status, second.status) == ('ready', 'waiting-on-dependency')
        assert (first.writes_files, first.writes_services) == (['src/api/'], ['database'])
        assert (second.writes_files, second.writes_services) == (['src/ui/App.tsx'], None)
        assert _links(frontend['id']) == {backend['id']}

        for status in ('in-progress', 'done'):
            publish_command(redis_client, {'command': 'transitionStatus', 'actor': 'tester',
                                            'workItemId': backend['id'], 'status': status})
        _drain(redis_client)
    assert store.get_work_item(frontend['id']).status == 'ready'
    assert _dead(redis_client) == []


def test_rb_ac01_fixture_command_three_subtasks_with_disjoint_write_sets(clean_db, redis_client, redis_factory):
    """AC-01's fixture: one command, three subtasks, disjoint write sets, no
    blockers, under a story with no assigned agent."""
    story_id = str(uuid.uuid4())
    store.create_work_item({
        'id': story_id, 'project': PROJECT, 'type': 'story', 'displayName': 'Story',
        'storyDescription': 'd', 'acceptanceCriteria': 'a', 'implementationDetails': 'i',
        'testCases': 't', 'verificationInstructions': 'v',
    })
    assert store.get_work_item(story_id).assignee_agent_id is None
    entries = [_entry(writesFiles=[f'src/{n}/'], writesServices=[f'service-{n}']) for n in ('a', 'b', 'c')]
    with _running_consumer(redis_factory):
        _send(redis_client, _decomposition(story_id, *entries))
        _drain(redis_client)

    assert _dead(redis_client) == []
    for entry in entries:
        item = store.get_work_item(entry['id'])
        assert (str(item.parent_id), item.status) == (story_id, 'ready')
        assert (item.writes_files, item.writes_services) == (entry['writesFiles'], entry['writesServices'])
        assert _links(entry['id']) == set()


def _assert_rejected_at_once(redis_client, redis_factory, parent_id, subtasks, *named):
    before = WorkItem.objects.count()
    with _running_consumer(redis_factory):
        _send(redis_client, _decomposition(parent_id, *subtasks))
        _wait_dead(redis_client)
    (dead,) = _dead(redis_client)
    assert not dead['reason'].startswith('retry exhausted')
    assert dead['attempts'] == 1
    assert WorkItem.objects.count() == before
    (body,) = _comments(parent_id)
    for text in named:
        assert text in body
    return body


def test_rb_req07_a_blocker_under_another_parent_is_rejected_on_the_first_attempt(
        clean_db, redis_client, redis_factory):
    parent_id, other_parent = _parent(), _parent()
    foreign = _entry()
    handle_command(_decomposition(other_parent, foreign))
    subtask = _entry([foreign['id']])
    _assert_rejected_at_once(redis_client, redis_factory, parent_id, [subtask, _entry()],
                             f'{subtask["id"]} (blocked by {foreign["id"]})')


def test_rb_req07_the_parent_itself_is_not_a_valid_blocker(clean_db, redis_client, redis_factory):
    parent_id = _parent()
    subtask = _entry([parent_id])
    _assert_rejected_at_once(redis_client, redis_factory, parent_id, [subtask],
                             f'{subtask["id"]} (blocked by {parent_id})')


def test_rb_req07_a_subtask_that_names_itself_is_rejected_on_the_first_attempt(
        clean_db, redis_client, redis_factory):
    parent_id = _parent()
    subtask = _entry()
    subtask['Blocked By'] = [subtask['id']]
    _assert_rejected_at_once(redis_client, redis_factory, parent_id, [subtask],
                             f'{subtask["id"]} (blocked by {subtask["id"]})')


def test_rb_req07_a_batch_cycle_is_rejected_on_the_first_attempt_even_beside_an_unknown_blocker(
        clean_db, redis_client, redis_factory):
    parent_id = _parent()
    a, b = _entry(), _entry()
    a['Blocked By'], b['Blocked By'] = [b['id']], [a['id']]
    waiting = _entry([str(uuid.uuid4())])
    _assert_rejected_at_once(redis_client, redis_factory, parent_id, [a, b, waiting],
                             f'{a["id"]} (blocked by {b["id"]})', f'{b["id"]} (blocked by {a["id"]})')


def test_rb_req07_a_blocker_that_appears_before_the_second_attempt_is_linked(clean_db, redis_client, redis_factory):
    parent_id = _parent()
    blocker = _entry()
    dependent = _entry([blocker['id']])
    with _running_consumer(redis_factory, retries=True):
        entry_id = _send(redis_client, _decomposition(parent_id, dependent))
        wait_for(lambda: _attempts(redis_client, entry_id) == 1, expected='the first attempt')
        _send(redis_client, _decomposition(parent_id, blocker))
        wait_for(lambda: store.get_work_item(dependent['id']) is not None, timeout_s=15,
                 expected='the dependent to be created on a retry')
    assert store.get_work_item(dependent['id']).status == 'waiting-on-dependency'
    assert _links(dependent['id']) == {blocker['id']}
    assert _comments(parent_id) == []
    assert _dead(redis_client) == []


def test_rb_req07_a_blocker_that_never_appears_is_reported_once_after_the_last_attempt(
        clean_db, redis_client, redis_factory):
    parent_id, missing = _parent(), str(uuid.uuid4())
    dependent, sibling = _entry([missing]), _entry()
    with _running_consumer(redis_factory, retries=True):
        entry_id = _send(redis_client, _decomposition(parent_id, dependent, sibling))
        wait_for(lambda: _attempts(redis_client, entry_id) == 2, timeout_s=15, expected='the second attempt')
        assert _comments(parent_id) == [], 'nothing is reported before the last attempt'
        _wait_dead(redis_client, timeout_s=20)
    (dead,) = _dead(redis_client)
    assert dead['reason'].startswith('retry exhausted')
    assert dead['attempts'] == 3
    assert store.get_work_item(dependent['id']) is None
    assert store.get_work_item(sibling['id']) is None
    (body,) = _comments(parent_id)
    assert f'{dependent["id"]} (blocked by {missing})' in body


def test_rb_req07_a_redelivered_last_attempt_leaves_one_comment(clean_db, redis_client, redis_factory):
    """The consumer fails after it wrote the comment and before it wrote the
    dead letter, so the last attempt is delivered again."""
    parent_id = _parent()
    calls = []
    with _running_consumer(redis_factory, retries=True) as consumer:
        report = consumer.on_exhausted

        def interrupted(envelope, err):
            report(envelope, err)
            calls.append(len(_comments(parent_id)))
            if len(calls) == 1:
                raise RuntimeError('interrupted before the dead letter')

        consumer.on_exhausted = interrupted
        _send(redis_client, _decomposition(parent_id, _entry([str(uuid.uuid4())])))
        _wait_dead(redis_client, timeout_s=25)
    assert calls == [1, 1]
    assert len(_comments(parent_id)) == 1


def test_rb_req07_a_comment_that_cannot_be_written_is_retried_before_the_dead_letter(
        clean_db, redis_client, redis_factory, monkeypatch):
    parent_id = _parent()
    real, failures = store.append_comment, []

    def failing_once(*args, **kwargs):
        if not failures:
            failures.append(1)
            raise RuntimeError('comment store unavailable')
        return real(*args, **kwargs)

    monkeypatch.setattr(store, 'append_comment', failing_once)
    with _running_consumer(redis_factory, retries=True):
        _send(redis_client, _decomposition(parent_id, _entry([str(uuid.uuid4())])))
        _wait_dead(redis_client, timeout_s=25)
    assert failures == [1]
    assert len(_comments(parent_id)) == 1


def _rows():
    return (WorkItem.objects.count(), WorkItemLink.objects.count(), WorkItemHistory.objects.count(),
            OutboxEvent.objects.count())


def test_rb_req08_a_redelivered_command_leaves_a_started_subtask_as_it_is(clean_db, redis_client, redis_factory):
    parent_id = _parent()
    root = _entry(writesFiles=['src/api/'])
    dependent = _entry([root['id']])
    envelope = _decomposition(parent_id, root, dependent)
    with _running_consumer(redis_factory):
        _send(redis_client, envelope)
        _drain(redis_client)
        store.transition_status(root['id'], 'in-progress', actor='tester')

        # The marker is created first, so that the rows counted around the
        # redelivery are the redelivery's own plus one more marker's.
        before = _rows()
        _drain(redis_client)
        marker = tuple(b - a for a, b in zip(before, _rows()))
        before = _rows()
        _send(redis_client, envelope)
        _drain(redis_client)
        added = tuple(b - a for a, b in zip(before, _rows()))

    assert added == marker, '(items, links, history rows, events) the redelivery added beside its marker'
    assert store.get_work_item(root['id']).status == 'in-progress'
    assert store.get_work_item(dependent['id']).status == 'waiting-on-dependency'
    assert _dead(redis_client) == []


def test_rb_req08_an_id_under_another_parent_is_rejected_and_that_item_is_unchanged(
        clean_db, redis_client, redis_factory):
    parent_id, other_parent = _parent(), _parent()
    taken = _entry(writesFiles=['src/api/'])
    handle_command(_decomposition(other_parent, taken))
    before = WorkItem.objects.filter(id=taken['id']).values().get()
    repeated = {**taken, 'displayName': 'Other', 'writesFiles': ['src/ui/']}
    _assert_rejected_at_once(redis_client, redis_factory, parent_id, [repeated, _entry()], taken['id'])
    assert WorkItem.objects.filter(id=taken['id']).values().get() == before


def test_rb_req08_an_id_that_belongs_to_an_item_with_no_parent_is_rejected(clean_db, redis_client, redis_factory):
    parent_id, orphan = _parent(), _parent()
    _assert_rejected_at_once(redis_client, redis_factory, parent_id, [_entry(id=orphan)], orphan)
    assert store.get_work_item(orphan).parent_id is None
