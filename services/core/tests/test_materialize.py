"""Mirrors the Node reference implementation's materialize.test.js (not carried into this repository)."""

from __future__ import annotations

import threading
import time
import uuid
from types import SimpleNamespace

import pytest
from django.db import DatabaseError, connection, transaction

from workitems import command_consumer, materialize, project_config, readstore, store
from workitems.envelope import Kind, build_envelope
from workitems.materialize import (
    MaterializationAcceptanceCriteriaError,
    MaterializationForeignBlockerError,
    MaterializationNoProgressError,
    MaterializationUnresolvedArtifactError,
    MaterializationValidationError,
    materialize_decomposition,
)
from workitems.models import (
    JiraDecompositionProposal, OutboxEvent, WorkItem, WorkItemComment, WorkItemHistory, WorkItemLink,
)

from tests.jira_fixture import jira_instance, permissive_jira, posted_comment_texts  # noqa: F401 - pytest fixtures, used by name
from tests.test_work_item_references_store import make_artifact
from tests.wait_support import wait_for

PROJECT = 'test-project'


def test_order_independent_forward_reference_resolves_in_one_pass(clean_db):
    a, b, c = uuid.uuid4(), uuid.uuid4(), uuid.uuid4()
    # c is declared BEFORE b in the array, but c is blocked by b — the
    # algorithm must not assume declaration order matches dependency order.
    subtasks = [
        {'id': a, 'displayName': 'A (root)', 'description': 'a', 'agent': 'backend-agent', 'Blocked By': []},
        {'id': c, 'displayName': 'C (blocked by B)', 'description': 'c', 'agent': 'backend-agent', 'Blocked By': [b]},
        {'id': b, 'displayName': 'B (blocked by A)', 'description': 'b', 'agent': 'backend-agent', 'Blocked By': [a]},
    ]

    materialize_decomposition({'subtasks': subtasks}, PROJECT, actor='refinement-agent')

    item_a = store.get_work_item(a)
    item_b = store.get_work_item(b)
    item_c = store.get_work_item(c)
    assert item_a.status == 'ready'
    assert item_b.status == 'waiting-on-dependency'
    assert item_c.status == 'waiting-on-dependency'

    assert WorkItemLink.objects.count() == 2


def test_req04_completing_blocker_unblocks_dependent(clean_db):
    a, b = uuid.uuid4(), uuid.uuid4()
    subtasks = [
        {'id': a, 'displayName': 'A', 'description': 'a', 'agent': 'backend-agent', 'Blocked By': []},
        {'id': b, 'displayName': 'B', 'description': 'b', 'agent': 'backend-agent', 'Blocked By': [a]},
    ]
    materialize_decomposition({'subtasks': subtasks}, PROJECT, actor='refinement-agent')

    assert store.get_work_item(b).status == 'waiting-on-dependency'

    store.transition_status(a, 'in-progress', actor='tester')
    store.transition_status(a, 'done', actor='tester')

    assert store.get_work_item(b).status == 'ready'


def test_atomic_rejection_invalid_agent_rejects_whole_batch(clean_db):
    a, b = uuid.uuid4(), uuid.uuid4()
    subtasks = [
        {'id': a, 'displayName': 'Valid', 'description': 'a', 'agent': 'backend-agent', 'Blocked By': []},
        {'id': b, 'displayName': 'Invalid', 'description': 'b', 'agent': 'ghost-agent', 'Blocked By': []},
    ]

    with pytest.raises(MaterializationValidationError):
        materialize_decomposition({'subtasks': subtasks}, PROJECT, actor='refinement-agent')

    assert store.get_work_item(a) is None
    assert store.get_work_item(b) is None


def test_no_progress_missing_blocker_reference_reported(clean_db):
    a = uuid.uuid4()
    ghost_blocker_id = uuid.uuid4()  # never declared in this batch
    subtasks = [
        {'id': a, 'displayName': 'Stuck', 'description': 'a', 'agent': 'backend-agent', 'Blocked By': [ghost_blocker_id]},
    ]

    with pytest.raises(MaterializationNoProgressError) as exc_info:
        materialize_decomposition({'subtasks': subtasks}, PROJECT, actor='refinement-agent')

    assert len(exc_info.value.unresolved) == 1
    assert exc_info.value.unresolved[0]['id'] == a


def test_redelivery_of_already_materialized_batch_is_idempotent(clean_db):
    a, b = uuid.uuid4(), uuid.uuid4()
    subtasks = [
        {'id': a, 'displayName': 'A', 'description': 'a', 'agent': 'backend-agent', 'Blocked By': []},
        {'id': b, 'displayName': 'B', 'description': 'b', 'agent': 'backend-agent', 'Blocked By': [a]},
    ]
    materialize_decomposition({'subtasks': subtasks}, PROJECT, actor='refinement-agent')
    materialize_decomposition({'subtasks': subtasks}, PROJECT, actor='refinement-agent')  # redelivery

    from workitems.models import WorkItem
    assert WorkItem.objects.filter(id__in=[a, b]).count() == 2
    assert WorkItemLink.objects.count() == 1


# ---------------------------------------------------------------------------
# v4.1 agent-artifact-automation.md REQ-01 — a subtask proposal's optional
# specificationLink/artifactLinks forward unchanged onto create_work_item,
# and an unresolved artifact id rolls back the whole call and names both
# the subtask and the artifact id. tests/test_v41_materialize_references.py
# covers the same requirement through the real Streams command path (this
# track's gate-1 enforcement point); these exercise materialize.py's own
# per-proposal wrapping directly.
# ---------------------------------------------------------------------------

def test_req01_materialize_decomposition_forwards_references_to_create_work_item(clean_db):
    spec_artifact = make_artifact()
    link_artifact = make_artifact()
    subtask_id = uuid.uuid4()
    subtasks = [{
        'id': subtask_id, 'displayName': 'Backend: implement endpoint', 'description': 'do it',
        'agent': 'backend-agent', 'Blocked By': [],
        'specificationLink': {'artifactId': str(spec_artifact.id), 'requirementId': 'REQ-9'},
        'artifactLinks': [str(link_artifact.id)],
    }]

    materialize_decomposition({'subtasks': subtasks}, PROJECT, actor='refinement-agent')

    link = readstore.get_specification_link(subtask_id)
    assert link.artifact_id == spec_artifact.id
    assert link.requirement_id == 'REQ-9'
    assert [l.artifact_id for l in readstore.list_artifact_links(subtask_id)] == [link_artifact.id]


def test_req01_unresolved_artifact_link_rolls_back_and_names_subtask_and_artifact(clean_db):
    parent_id = uuid.uuid4()
    store.create_work_item({'id': parent_id, 'project': PROJECT, 'type': 'task', 'displayName': 'Parent'})
    subtask_id = uuid.uuid4()
    bogus_artifact_id = uuid.uuid4()
    subtasks = [{
        'id': subtask_id, 'displayName': 'Backend: implement endpoint', 'description': 'do it',
        'agent': 'backend-agent', 'Blocked By': [],
        'artifactLinks': [str(bogus_artifact_id)],
    }]

    with pytest.raises(MaterializationUnresolvedArtifactError) as exc_info:
        materialize_decomposition(
            {'parentWorkItemId': str(parent_id), 'subtasks': subtasks}, PROJECT, actor='refinement-agent',
        )

    assert exc_info.value.subtask_id == subtask_id
    assert str(bogus_artifact_id) in str(exc_info.value)
    assert store.get_work_item(subtask_id) is None

    parent = store.get_work_item(parent_id)
    assert parent.status == 'needs-clarification'


def test_req01_unresolved_artifact_without_a_parent_still_raises_without_crashing(clean_db):
    """materialize_decomposition's own unit-level entry point (unlike
    handleCreateSubtask/gateway.js, which always supplies a
    parentWorkItemId) may be called with none, as every other test in this
    file already does — the report-on-parent step must not itself error
    when there is no parent to report on."""
    subtask_id = uuid.uuid4()
    bogus_artifact_id = uuid.uuid4()
    subtasks = [{
        'id': subtask_id, 'displayName': 'Backend: implement endpoint', 'description': 'do it',
        'agent': 'backend-agent', 'Blocked By': [],
        'artifactLinks': [str(bogus_artifact_id)],
    }]

    with pytest.raises(MaterializationUnresolvedArtifactError):
        materialize_decomposition({'subtasks': subtasks}, PROJECT, actor='refinement-agent')

    assert store.get_work_item(subtask_id) is None


def test_req01_subtask_with_neither_reference_is_unaffected(clean_db):
    """A decomposition that uses neither field behaves exactly as before —
    no specification link, no artifact links, no new failure mode."""
    a = uuid.uuid4()
    subtasks = [{'id': a, 'displayName': 'A', 'description': 'a', 'agent': 'backend-agent', 'Blocked By': []}]

    materialize_decomposition({'subtasks': subtasks}, PROJECT, actor='refinement-agent')

    assert readstore.get_specification_link(a) is None
    assert readstore.list_artifact_links(a) == []


def test_req05_forward_query_enumerates_a_decomposition_created_subtask(clean_db):
    """REQ-05: "the forward query (work-items.md REQ-06) ... MUST enumerate
    the story and every subtask created from it" — this feature adds the
    subtask rows that query traverses; work-items.md REQ-06's own query
    mechanism is unchanged and already covered
    (test_work_item_references_store.py's
    test_forward_query_req06_enumerates_every_work_item_recording_the_link).
    What's new here is that a decomposition-created subtask's
    specification link is recorded in a shape that query actually finds."""
    artifact = make_artifact()
    subtask_id = uuid.uuid4()
    subtasks = [{
        'id': subtask_id, 'displayName': 'Backend: implement endpoint', 'description': 'do it',
        'agent': 'backend-agent', 'Blocked By': [],
        'specificationLink': {'artifactId': str(artifact.id), 'requirementId': 'REQ-9'},
    }]

    materialize_decomposition({'subtasks': subtasks}, PROJECT, actor='refinement-agent')

    rows = readstore.list_work_items(project=PROJECT, spec_artifact_id=str(artifact.id), requirement_id='REQ-9')
    assert {r.id for r in rows} == {subtask_id}


# ---------------------------------------------------------------------------
# refinement-blockers-and-write-sets.md REQ-06 and REQ-08. The lock tests use
# a second real connection: each thread below has its own.
# ---------------------------------------------------------------------------


def _parent():
    parent_id = uuid.uuid4()
    store.create_work_item({'id': parent_id, 'project': PROJECT, 'type': 'task', 'displayName': 'Parent'})
    return parent_id


def _entry(blocked_by=(), **fields):
    return {'id': uuid.uuid4(), 'displayName': 'S', 'description': 's', 'agent': 'backend-agent',
            'Blocked By': list(blocked_by), **fields}


def _materialize(parent_id, *subtasks):
    materialize_decomposition({'parentWorkItemId': parent_id, 'subtasks': list(subtasks)}, PROJECT,
                              actor='refinement-agent')


def _finish(item_id):
    store.transition_status(item_id, 'in-progress', actor='tester')
    store.transition_status(item_id, 'done', actor='tester')


def _status(item):
    return store.get_work_item(item['id']).status


class _Connection(threading.Thread):
    """`work` on a second database connection. `join_ok` re-raises its
    failure, so that a broken thread fails the test."""

    def __init__(self, work):
        super().__init__(daemon=True)
        self._work, self.error = work, None
        self.start()

    def run(self):
        try:
            self._work()
        except BaseException as err:  # noqa: BLE001 - re-raised by join_ok
            self.error = err
        finally:
            connection.close()

    def join_ok(self):
        self.join(timeout=20)
        assert not self.is_alive(), 'the second connection did not finish'
        if self.error is not None:
            raise self.error


def _waiting_on_a_lock():
    with connection.cursor() as cursor:
        # Inside a transaction the activity view is otherwise read once.
        cursor.execute('SELECT pg_stat_clear_snapshot()')
        cursor.execute("SELECT count(*) FROM pg_stat_activity "
                       "WHERE datname = current_database() AND wait_event_type = 'Lock'")
        return cursor.fetchone()[0]


def _wait_until_blocked(sessions=1):
    wait_for(lambda: _waiting_on_a_lock() == sessions, expected=f'{sessions} session(s) waiting on a row lock',
             observed=_waiting_on_a_lock)


def test_rb_req06_a_subtask_whose_only_blocker_is_done_is_ready_in_the_same_command(clean_db):
    parent_id, blocker = _parent(), _entry()
    _materialize(parent_id, blocker)
    _finish(blocker['id'])
    dependent = _entry([blocker['id']])
    _materialize(parent_id, dependent)
    assert _status(dependent) == 'ready'
    assert WorkItemLink.objects.filter(from_work_item_id=blocker['id'], to_work_item_id=dependent['id']).count() == 1


def test_rb_req06_a_subtask_waits_while_any_of_its_blockers_is_not_done(clean_db):
    parent_id, done, open_, in_batch = _parent(), _entry(), _entry(), _entry()
    _materialize(parent_id, done, open_)
    _finish(done['id'])
    on_open, on_batch = _entry([done['id'], open_['id']]), _entry([done['id'], in_batch['id']])
    _materialize(parent_id, on_batch, on_open, in_batch)
    assert (_status(on_open), _status(on_batch), _status(in_batch)) == (
        'waiting-on-dependency', 'waiting-on-dependency', 'ready')
    assert WorkItemLink.objects.filter(to_work_item_id=on_open['id']).count() == 2
    assert WorkItemLink.objects.filter(to_work_item_id=on_batch['id']).count() == 2


def test_rb_req06_an_undeclared_write_set_is_stored_as_null(clean_db):
    entry = _entry()
    _materialize(_parent(), entry)
    item = store.get_work_item(entry['id'])
    assert (item.writes_files, item.writes_services) == (None, None)


def test_rb_req06_blocker_completed_while_the_materializer_holds_its_row(clean_db, monkeypatch):
    """The materializer has read the blocker as unfinished. The completion
    on the second connection waits for it, and then unblocks the dependent."""
    parent_id, blocker = _parent(), _entry()
    _materialize(parent_id, blocker)
    store.transition_status(blocker['id'], 'in-progress', actor='tester')
    dependent = _entry([blocker['id']])
    paused, go = threading.Event(), threading.Event()
    real = store.create_work_item

    def pausing(*args, **kwargs):
        paused.set()
        assert go.wait(20)
        return real(*args, **kwargs)

    monkeypatch.setattr(store, 'create_work_item', pausing)
    materializer = _Connection(lambda: _materialize(parent_id, dependent))
    assert paused.wait(20)
    completion = _Connection(lambda: store.transition_status(blocker['id'], 'done', actor='tester'))
    _wait_until_blocked()
    assert _status(blocker) == 'in-progress'
    go.set()
    materializer.join_ok()
    completion.join_ok()
    assert (_status(blocker), _status(dependent)) == ('done', 'ready')


def test_rb_req06_blocker_completion_committed_while_the_materializer_waits_for_its_row(clean_db):
    """The completion holds the blocker's row first and has already looked
    for dependents. The materializer waits, then reads `done`."""
    parent_id, blocker = _parent(), _entry()
    _materialize(parent_id, blocker)
    store.transition_status(blocker['id'], 'in-progress', actor='tester')
    dependent = _entry([blocker['id']])
    with transaction.atomic():
        store.transition_status(blocker['id'], 'done', actor='tester')
        materializer = _Connection(lambda: _materialize(parent_id, dependent))
        _wait_until_blocked()
    materializer.join_ok()
    assert _status(dependent) == 'ready'


def test_rb_req06_blockers_are_locked_in_id_order(clean_db):
    """While the lowest blocker is held elsewhere, the materializer holds no
    other one; once it has the lowest, it takes the rest."""
    parent_id = _parent()
    blockers = sorted((_entry() for _ in range(3)), key=lambda e: e['id'])
    _materialize(parent_id, *reversed(blockers))
    dependent = _entry([b['id'] for b in reversed(blockers)])
    with transaction.atomic():
        WorkItem.objects.select_for_update().get(id=blockers[0]['id'])
        materializer = _Connection(lambda: _materialize(parent_id, dependent))
        _wait_until_blocked()
        for blocker in blockers[1:]:
            try:
                WorkItem.objects.select_for_update(nowait=True).get(id=blocker['id'])
            except DatabaseError as err:
                pytest.fail(f'a later blocker was locked before the first: {err}')
    materializer.join_ok()
    assert _status(dependent) == 'waiting-on-dependency'


def test_rb_req08_a_partly_repeated_command_creates_only_what_is_missing(clean_db):
    parent_id, done, started = _parent(), _entry(writesFiles=['a/']), _entry()
    _materialize(parent_id, done, started)
    _finish(done['id'])
    store.transition_status(started['id'], 'in-progress', actor='tester')
    kept = [done['id'], started['id']]
    before = (list(WorkItem.objects.filter(id__in=kept).order_by('id').values()),
              WorkItemHistory.objects.filter(work_item_id__in=kept).count())

    # The repeated entries name a blocker, a write set and a missing item
    # that their first delivery did not; none of it reaches them.
    on_done, on_started = _entry([done['id']]), _entry([started['id']])
    _materialize(parent_id, on_done, on_started,
                 {**done, 'writesFiles': ['b/'], 'Blocked By': [uuid.uuid4()]},
                 {**started, 'Blocked By': [on_done['id']]})

    assert (list(WorkItem.objects.filter(id__in=kept).order_by('id').values()),
            WorkItemHistory.objects.filter(work_item_id__in=kept).count()) == before
    assert WorkItemLink.objects.filter(to_work_item_id__in=kept).count() == 0
    assert (_status(on_done), _status(on_started)) == ('ready', 'waiting-on-dependency')


def test_rb_req08_the_same_command_twice_adds_no_row(clean_db):
    parent_id, root = _parent(), _entry()
    batch = [root, _entry([root['id']])]
    _materialize(parent_id, *batch)
    models = (WorkItem, WorkItemLink, WorkItemHistory, OutboxEvent)
    before = [m.objects.count() for m in models]
    _materialize(parent_id, *batch)
    assert [m.objects.count() for m in models] == before


def test_rb_req08_a_parent_id_in_another_spelling_is_the_same_parent(clean_db):
    parent_id, root = _parent(), _entry()
    _materialize(str(parent_id).upper(), root)
    dependent = _entry([root['id']])
    _materialize(str(parent_id).upper(), root, dependent)
    assert _status(dependent) == 'waiting-on-dependency'


def test_rb_req07_a_refused_batch_creates_none_of_its_subtasks(clean_db):
    parent_id, foreign = _parent(), _entry()
    _materialize(_parent(), foreign)
    good, bad = _entry(), _entry([foreign['id']])
    with pytest.raises(MaterializationForeignBlockerError) as excinfo:
        _materialize(parent_id, good, bad)
    assert excinfo.value.unresolved == [
        {'id': bad['id'], 'displayName': 'S', 'blockedBy': [foreign['id']]}]
    assert store.get_work_item(good['id']) is None
    assert store.get_work_item(bad['id']) is None


def test_rb_req06_a_siblings_completion_does_not_deadlock_with_the_materializer(clean_db, monkeypatch):
    """The blocker waits on a sibling. The sibling's completion locks the
    parent and then the blocker, the reverse of what creating a child of the
    parent with that blocker needs."""
    parent_id, b = _parent(), _entry()
    a = _entry([b['id']])
    _materialize(parent_id, b, a)
    store.transition_status(b['id'], 'in-progress', actor='tester')
    c = _entry([a['id']])
    paused, go = threading.Event(), threading.Event()
    real = store.create_work_item

    def pausing(*args, **kwargs):
        paused.set()
        assert go.wait(20)
        return real(*args, **kwargs)

    monkeypatch.setattr(store, 'create_work_item', pausing)
    materializer = _Connection(lambda: _materialize(parent_id, c))
    assert paused.wait(20)
    completion = _Connection(lambda: store.transition_status(b['id'], 'done', actor='tester'))
    _wait_until_blocked()
    go.set()
    materializer.join_ok()
    completion.join_ok()
    assert (_status(b), _status(a), _status(c)) == ('done', 'ready', 'waiting-on-dependency')


def test_rb_req06_the_materializer_holds_no_blocker_while_it_waits_for_the_parent(clean_db, monkeypatch):
    """The same two rows, with the other connection first on the parent."""
    parent_id, blocker = _parent(), _entry()
    _materialize(parent_id, blocker)
    dependent = _entry([blocker['id']])
    retried = threading.Event()

    def sleep(seconds):
        retried.set()
        time.sleep(seconds)

    monkeypatch.setattr(materialize, 'time', SimpleNamespace(sleep=sleep))
    with transaction.atomic():
        WorkItem.objects.select_for_update().get(id=parent_id)
        materializer = _Connection(lambda: _materialize(parent_id, dependent))
        assert retried.wait(20)
        WorkItem.objects.select_for_update().get(id=blocker['id'])
        assert store.get_work_item(dependent['id']) is None
    materializer.join_ok()
    assert _status(dependent) == 'waiting-on-dependency'


# ---------------------------------------------------------------------------
# Assure 1 REQ-01 — every new subtask carries a list of acceptance criteria.
# Each case goes through both routes that create subtasks, through the
# command consumer's own handler: `record` (local mode) and `push` (Jira mode).
# ---------------------------------------------------------------------------

AC_STORY_DETAIL = {'behavior': 'b', 'acceptanceCriteria': 'ac', 'constraints': 'c',
                   'edgeCases': 'e', 'outOfScope': 'oos'}
GOOD_DESCRIPTION = 'Build the endpoint.\n\n## Acceptance Criteria\n- it answers 200\n* it logs the call\n3. it is documented'

REFUSED_DESCRIPTIONS = {
    'a missing heading': ('Build the endpoint.', 'has no ## Acceptance Criteria heading'),
    'an empty section': ('Build it.\n\n## Acceptance Criteria\n\n## Notes\n- not a criterion',
                         'section has no list entry'),
    'a section with a prose line': ('## Acceptance Criteria\n- it answers 200\nwhich it must do fast',
                                    'the line "which it must do fast" in ## Acceptance Criteria is not a list entry'),
    'two equal entries': ('## Acceptance Criteria\n- it answers 200\n*  it answers 200 ',
                          'the criterion "it answers 200" appears twice'),
}


def _ac_story(*, external_key=None):
    parent_id = str(uuid.uuid4())
    store.create_work_item({'id': parent_id, 'project': PROJECT, 'type': 'story', 'displayName': 'A story',
                            'status': 'ready', 'storyDetail': AC_STORY_DETAIL,
                            'assigneeAgentId': 'refinement-agent',
                            **({'externalKey': external_key} if external_key else {})})
    return parent_id


def _ac_proposal(display_name, description):
    return {'id': str(uuid.uuid4()), 'displayName': display_name, 'description': description,
            'agent': 'backend-agent', 'Blocked By': []}


def _ac_command(parent_id, subtasks, message_id):
    envelope = build_envelope(Kind.WORK_ITEM_COMMAND, PROJECT, payload={
        'command': 'materializeDecomposition', 'actor': 'refinement-agent',
        'message': {'parentWorkItemId': parent_id, 'subtasks': subtasks},
    })
    envelope['messageId'] = message_id
    return envelope


@pytest.fixture(params=['record', 'push'])
def ac_route(request, clean_db):
    """One route per run. `comments()` reads the rejection comments the
    route leaves on the parent: rows in local mode, posted Jira comments in
    Jira mode, where nothing is recorded."""
    if request.param == 'record':
        parent_id = _ac_story()
        return SimpleNamespace(
            name='record', parent_id=parent_id,
            comments=lambda: list(WorkItemComment.objects.filter(work_item_id=parent_id)
                                  .values_list('body', flat=True)),
            created=lambda proposals: [p['id'] for p in proposals if store.get_work_item(p['id'])],
        )
    jira = request.getfixturevalue('jira_instance')
    parent_id = _ac_story(external_key='TP-1')
    jira.add_issue('TP-1', issuetype='Story', status='Shovel Ready')
    project_config.set_mode(PROJECT, 'jira', jira_project_key='TP')
    return SimpleNamespace(
        name='push', parent_id=parent_id, jira=jira,
        comments=lambda: [t for t in posted_comment_texts() if 'materializeDecomposition rejected' in t],
        created=lambda proposals: [p['id'] for p in proposals if jira_writer_key(p['id'])],
    )


def jira_writer_key(proposal_id):
    row = JiraDecompositionProposal.objects.filter(proposal_id=proposal_id).first()
    return row.jira_key if row else None


@pytest.mark.parametrize('case', list(REFUSED_DESCRIPTIONS))
def test_ac_req01_a_subtask_without_a_valid_list_refuses_the_whole_request(ac_route, case):
    description, reason = REFUSED_DESCRIPTIONS[case]
    good = _ac_proposal('Good subtask', GOOD_DESCRIPTION)
    bad = _ac_proposal('Bad subtask', description)
    status_before = store.get_work_item(ac_route.parent_id).status
    envelope = _ac_command(ac_route.parent_id, [good, bad], message_id=f'ac-{ac_route.name}-{case}')

    with pytest.raises(MaterializationAcceptanceCriteriaError) as excinfo:
        command_consumer._handler(envelope)

    assert excinfo.value.code == 'MATERIALIZATION_ACCEPTANCE_CRITERIA'
    assert command_consumer.is_permanent_rejection(excinfo.value)
    assert getattr(excinfo.value, 'permanent', False) is True
    assert ac_route.created([good, bad]) == [], 'no subtask of the request exists'
    assert WorkItem.objects.filter(parent_id=ac_route.parent_id).count() == 0
    (body,) = ac_route.comments()
    assert '[system] materializeDecomposition rejected: ' in body
    assert f'"Bad subtask" ({bad["id"]})' in body
    assert reason in body
    assert good['id'] not in body, 'only the subtask at fault is named'
    assert store.get_work_item(ac_route.parent_id).status == status_before, 'the parent keeps its status'

    with pytest.raises(MaterializationAcceptanceCriteriaError):
        command_consumer._handler(envelope)
    assert len(ac_route.comments()) == 1, 'the same command delivered again adds no comment'
    if ac_route.name == 'push':
        assert ac_route.jira.created == [], 'nothing created in Jira'


def test_ac_req01_every_subtask_at_fault_is_named_with_its_reason(ac_route):
    missing = _ac_proposal('No heading', 'prose only')
    twice = _ac_proposal('Heading twice', '## Acceptance Criteria\n- a\n## Acceptance Criteria\n- b')
    nested = _ac_proposal('Nested heading', '## Acceptance Criteria\n- a\n### Detail\n- b')
    bare = _ac_proposal('Bare marker', '## Acceptance Criteria\r\n- a\r\n-\r\n')
    absent = {'id': str(uuid.uuid4()), 'displayName': 'No description', 'agent': 'backend-agent', 'Blocked By': []}
    null = _ac_proposal('Null description', None)
    proposals = [missing, twice, nested, bare, absent, null]

    with pytest.raises(MaterializationAcceptanceCriteriaError) as excinfo:
        command_consumer._handler(_ac_command(ac_route.parent_id, proposals, message_id=f'ac-all-{ac_route.name}'))

    text = str(excinfo.value)
    assert [f['id'] for f in excinfo.value.faults] == [p['id'] for p in proposals]
    for proposal in proposals:
        assert f'"{proposal["displayName"]}" ({proposal["id"]})' in text
    assert 'heading 2 times' in text
    assert 'the line "### Detail" in ## Acceptance Criteria is not a list entry' in text
    assert 'the line "-" in ## Acceptance Criteria is a list marker with no text' in text
    assert text.count('has no ## Acceptance Criteria heading') == 3
    assert ac_route.created(proposals) == []
    (body,) = ac_route.comments()
    for proposal in proposals:
        assert proposal['id'] in body


def test_ac_req01_a_correct_request_creates_every_subtask_with_its_description_unchanged(ac_route):
    crlf = 'Do it.\r\n## Acceptance Criteria\r\n1. it is done\r\n2. it is tested\r\n'
    sectioned = '## Acceptance Criteria\n- one\n# Notes\nprose after a level-1 heading is outside the section'
    proposals = [_ac_proposal('First', GOOD_DESCRIPTION), _ac_proposal('Second', crlf),
                 _ac_proposal('Third', sectioned)]

    command_consumer._handler(_ac_command(ac_route.parent_id, proposals, message_id=f'ac-ok-{ac_route.name}'))

    assert ac_route.comments() == []
    assert ac_route.created(proposals) == [p['id'] for p in proposals]
    if ac_route.name == 'record':
        for proposal in proposals:
            assert store.get_work_item(proposal['id']).description == proposal['description']
    else:
        by_key = {entry['key']: entry['fields'] for entry in ac_route.jira.created}
        for proposal in proposals:
            adf = by_key[jira_writer_key(proposal['id'])]['description']
            assert adf['content'][0]['content'][0]['text'] == proposal['description']


def test_ac_req01_a_redelivered_request_is_not_refused_for_what_it_already_created(ac_route):
    """The rule is for new subtasks only: a request delivered again gives
    today's result, on either route."""
    proposals = [_ac_proposal('First', GOOD_DESCRIPTION)]
    envelope = _ac_command(ac_route.parent_id, proposals, message_id=f'ac-again-{ac_route.name}')
    command_consumer._handler(envelope)
    command_consumer._handler(envelope)
    assert ac_route.created(proposals) == [proposals[0]['id']]
    assert ac_route.comments() == []


def test_ac_req01_an_existing_subtask_without_a_list_is_not_refused(clean_db):
    """A subtask from before the upgrade, named again by a request, is left
    as it is; a new subtask beside it is still checked."""
    parent_id = _ac_story()
    old_id = str(uuid.uuid4())
    store.create_work_item({'id': old_id, 'project': PROJECT, 'type': 'subtask', 'displayName': 'Old',
                            'description': 'from before the upgrade', 'assigneeAgentId': 'backend-agent',
                            'parentId': parent_id})
    old = {'id': old_id, 'displayName': 'Old', 'description': 'from before the upgrade',
           'agent': 'backend-agent', 'Blocked By': []}

    result = materialize_decomposition({'parentWorkItemId': parent_id, 'subtasks': [old]}, PROJECT)
    assert result == {'idToWorkItemId': {old_id: old_id}}

    new_bad = _ac_proposal('New', 'no list')
    with pytest.raises(MaterializationAcceptanceCriteriaError) as excinfo:
        materialize_decomposition({'parentWorkItemId': parent_id, 'subtasks': [old, new_bad]}, PROJECT)
    assert [f['id'] for f in excinfo.value.faults] == [new_bad['id']]


def test_ac_req01_a_subtask_from_before_the_upgrade_can_be_edited_dispatched_and_completed(clean_db):
    parent_id = _ac_story()
    old_id = str(uuid.uuid4())
    store.create_work_item({'id': old_id, 'project': PROJECT, 'type': 'subtask', 'displayName': 'Old',
                            'description': 'from before the upgrade', 'assigneeAgentId': 'backend-agent',
                            'parentId': parent_id})

    def send(payload, message_id):
        envelope = build_envelope(Kind.WORK_ITEM_COMMAND, PROJECT, payload={'actor': 'scrummaster', **payload})
        envelope['messageId'] = message_id
        command_consumer._handler(envelope)

    send({'command': 'assign', 'workItemId': old_id, 'agentId': 'refinement-agent'}, 'old-1')
    send({'command': 'appendComment', 'workItemId': old_id, 'author': 'operator', 'body': 'edited'}, 'old-2')
    for n, status in enumerate(('ready', 'in-progress', 'done'), start=3):
        send({'command': 'transitionStatus', 'workItemId': old_id, 'status': status}, f'old-{n}')

    item = store.get_work_item(old_id)
    assert (item.assignee_agent_id, item.status, item.description) == \
        ('refinement-agent', 'done', 'from before the upgrade')


@pytest.mark.parametrize('parent', ['a task', 'no parent id', 'an unknown parent'])
def test_ac_req01_a_request_whose_parent_is_not_a_known_story_is_exempt(clean_db, parent):
    proposal = _ac_proposal('No list', 'no list here')
    if parent == 'a task':
        parent_id = str(uuid.uuid4())
        store.create_work_item({'id': parent_id, 'project': PROJECT, 'type': 'task', 'displayName': 'Task'})
        materialize_decomposition({'parentWorkItemId': parent_id, 'subtasks': [proposal]}, PROJECT)
        assert store.get_work_item(proposal['id']).description == 'no list here'
    elif parent == 'no parent id':
        materialize_decomposition({'subtasks': [proposal]}, PROJECT)
        assert store.get_work_item(proposal['id']).description == 'no list here'
    else:
        try:
            materialize_decomposition({'parentWorkItemId': str(uuid.uuid4()), 'subtasks': [proposal]}, PROJECT)
        except MaterializationAcceptanceCriteriaError:  # pragma: no cover - the failure this test exists for
            pytest.fail('an unknown parent keeps the outcome it had before the rule')
        except Exception:  # noqa: BLE001 - whatever today's outcome is, it is not this rule's refusal
            pass


def test_ac_req01_the_check_runs_after_the_assignment_check(clean_db):
    parent_id = _ac_story()
    with pytest.raises(MaterializationValidationError):
        materialize_decomposition({'parentWorkItemId': parent_id, 'subtasks': [
            {'id': str(uuid.uuid4()), 'displayName': 'Ghost', 'description': 'no list', 'agent': 'ghost-agent'},
        ]}, PROJECT)
