"""
human-work-items.md — the User Assignee, in core.

REQ-01  the column, its index and its database-level integrity;
REQ-02  which users may be chosen (the `assignable-users` group);
REQ-03  every assignment write is validated, creation included;
REQ-04  setting and clearing the User Assignee, its history and event, and
        the refusal where the write gate answers push;
REQ-07  the "Assigned to me" admin view and the `assigneeUser` read filter;
REQ-13  the rejection comment's reason, permitted agents and recovery lines.

Every command here goes through `command_consumer._handler`, the function the
Streams consumer calls; every admin write through a signed-in test Client; the
read through the real HTTP view.

The `assignable-users` group is created by migration 0012, but `clean_db` is
pytest-django's `transactional_db`, whose flush empties every table — the
group's included — so each test creates the group it needs
(`assignable_users`), and one test proves the migration creates it.
"""

from __future__ import annotations

import uuid

import pytest
from django.contrib.auth import get_user_model
from django.contrib.auth.models import Group, Permission
from django.contrib.messages import get_messages
from django.db import IntegrityError, connection, transaction
from django.db.models import ProtectedError
from django.test import Client

from tests.artifacts_support import give_second_factor

from workitems import assignment, command_consumer, project_config, store, write_gate
from workitems.envelope import Kind, build_envelope
from workitems.models import OutboxEvent, WebhookFailure, WorkItem, WorkItemComment, WorkItemHistory

from tests.jira_fixture import permissive_jira  # noqa: F401 - a pytest fixture, used by name
from tests.jira_fixture import posted_comment_texts, requests_to

PROJECT = 'test-project'          # the fixture catalog: refinement-agent, backend-agent
UNCONFIGURED_PROJECT = 'no-such-project'


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------

@pytest.fixture
def assignable_users(clean_db):
    group, _ = Group.objects.get_or_create(name=assignment.ASSIGNABLE_USERS_GROUP)
    return group


def make_user(username, *, group=None, active=True, password=None, staff=False):
    user = get_user_model().objects.create_user(username, password=password)
    user.is_active = active
    user.is_staff = staff
    user.save()
    if group is not None:
        user.groups.add(group)
    return user


def command(payload, project=PROJECT, message_id=None):
    envelope = build_envelope(Kind.WORK_ITEM_COMMAND, project, payload=payload)
    if message_id:
        envelope['messageId'] = message_id
    return envelope


def new_item(project=PROJECT, **fields):
    item_id = uuid.uuid4()
    store.create_work_item({'id': item_id, 'project': project, 'type': 'task', 'displayName': 'X', **fields},
                           actor='tester')
    return item_id


def bodies_for(work_item_id):
    return list(WorkItemComment.objects.filter(work_item_id=work_item_id)
                .order_by('created_at').values_list('body', flat=True))


def assigned_events(work_item_id):
    return [e.payload for e in OutboxEvent.objects.filter(work_item_id=work_item_id, event_type='work_item.assigned')
            .order_by('created_at')]


def user_history(work_item_id):
    return list(WorkItemHistory.objects.filter(work_item_id=work_item_id, field='assignee_user')
                .order_by('occurred_at').values_list('old_value', 'new_value', 'actor'))


def assign_command(item_id, **fields):
    return command({'command': 'assign', 'actor': 'scrummaster', 'workItemId': str(item_id), **fields})


_INLINE_PREFIXES = (
    ('story_detail', '1'), ('release_detail', '1'), ('links_from', '1000'), ('links_to', '1000'),
    ('artifacts', '1000'), ('comments', '1000'), ('history', '1000'),
    ('specification_link', '1'), ('artifact_links', '1000'),
)


def admin_form(fields) -> dict:
    data = {
        'project': PROJECT, 'type': 'task', 'display_name': 'Via admin', 'description': '', 'status': 'proposed',
        'assignee_agent_id': '', 'assignee_user': '', 'priority': '0', 'writes_files': '', 'writes_services': '',
        'parent': '', 'external_key': '',
    }
    for prefix, max_num in _INLINE_PREFIXES:
        data.update({
            f'{prefix}-TOTAL_FORMS': '0', f'{prefix}-INITIAL_FORMS': '0',
            f'{prefix}-MIN_NUM_FORMS': '0', f'{prefix}-MAX_NUM_FORMS': max_num,
        })
    data.update(fields)
    return data


def change_form(item_id, overrides) -> dict:
    item = WorkItem.objects.get(id=item_id)
    return admin_form({
        'id': str(item.id), 'project': item.project, 'type': item.type, 'display_name': item.display_name,
        'status': item.status, 'assignee_agent_id': item.assignee_agent_id or '',
        'assignee_user': str(item.assignee_user_id or ''), 'priority': str(item.priority),
        **overrides,
    })


def superuser_client() -> Client:
    give_second_factor(get_user_model().objects.create_superuser('operator', 'operator@example.com', 'password123'))
    client = Client()
    assert client.login(username='operator', password='password123')
    return client


def flashed(response) -> list[str]:
    return [str(m) for m in get_messages(response.wsgi_request)]


# ---------------------------------------------------------------------------
# REQ-01 — the column, its index, its integrity
# ---------------------------------------------------------------------------

def test_req01_migration_adds_a_nullable_indexed_column_empty_on_every_existing_row_and_the_group(clean_db):
    from django.db.migrations.executor import MigrationExecutor

    executor = MigrationExecutor(connection)
    leaves = executor.loader.graph.leaf_nodes()
    executor.migrate([('workitems', '0011_v71_artifact_pull_request_ref')])
    existing_id = uuid.uuid4()
    try:
        with connection.cursor() as cursor:
            cursor.execute(
                "INSERT INTO work_item (id, type, display_name, status, priority, project, created_at, updated_at) "
                "VALUES (%s, 'task', 'pre-feature', 'ready', 0, %s, now(), now())", [existing_id, PROJECT],
            )
            cursor.execute("SELECT count(*) FROM auth_group WHERE name = %s", [assignment.ASSIGNABLE_USERS_GROUP])
            assert cursor.fetchone()[0] == 0, 'reversing 0012 removes the group'
    finally:
        MigrationExecutor(connection).migrate(leaves)

    with connection.cursor() as cursor:
        columns = {c.name: c for c in connection.introspection.get_table_description(cursor, 'work_item')}
        constraints = connection.introspection.get_constraints(cursor, 'work_item')
        cursor.execute('SELECT assignee_user_id FROM work_item WHERE id = %s', [existing_id])
        assert cursor.fetchone()[0] is None, 'an existing row has the column empty'
        cursor.execute("SELECT indexdef FROM pg_indexes WHERE tablename = 'work_item' "
                       "AND indexname = 'idx_work_item_assignee_user'")
        indexdef = cursor.fetchone()[0]

    assert 'assignee_user_id' in columns and columns['assignee_user_id'].null_ok
    assert '(assignee_user_id)' in indexdef
    assert any(c['foreign_key'] == ('auth_user', 'id') and c['columns'] == ['assignee_user_id']
               for c in constraints.values()), 'a database foreign key to the user accounts'
    assert Group.objects.filter(name=assignment.ASSIGNABLE_USERS_GROUP).exists(), 'the migration creates the group'
    assert not Group.objects.get(name=assignment.ASSIGNABLE_USERS_GROUP).user_set.exists(), \
        'no account is added to the group automatically'


def test_req01_a_nonexistent_user_fails_at_the_database(clean_db):
    item_id = new_item()
    missing_id = (get_user_model().objects.order_by('-id').values_list('id', flat=True).first() or 0) + 1000

    # The foreign key is deferred to commit (I-31), so check constraints now
    # rather than relying on the wrapping transaction's commit.
    with pytest.raises(IntegrityError):
        with transaction.atomic():
            with connection.cursor() as cursor:
                cursor.execute('UPDATE work_item SET assignee_user_id = %s WHERE id = %s', [missing_id, item_id])
                cursor.execute('SET CONSTRAINTS ALL IMMEDIATE')

    assert WorkItem.objects.get(id=item_id).assignee_user_id is None


def test_req01_deleting_a_user_who_is_a_user_assignee_is_refused_and_leaves_the_item(assignable_users):
    pat = make_user('pat', group=assignable_users)
    item_id = new_item(assigneeUser='pat')

    with pytest.raises(ProtectedError):
        pat.delete()

    pat.groups.clear()
    with pytest.raises(IntegrityError):
        with transaction.atomic():
            with connection.cursor() as cursor:
                cursor.execute('DELETE FROM auth_user WHERE id = %s', [pat.pk])
                cursor.execute('SET CONSTRAINTS ALL IMMEDIATE')

    assert get_user_model().objects.filter(pk=pat.pk).exists()
    assert WorkItem.objects.get(id=item_id).assignee_user_id == pat.pk

    # Deactivating is the way out, and leaves the item as it was.
    pat.is_active = False
    pat.save()
    assert WorkItem.objects.get(id=item_id).assignee_user_id == pat.pk


# ---------------------------------------------------------------------------
# REQ-02 — assignable users
# ---------------------------------------------------------------------------

def test_req02_an_active_member_succeeds_and_each_refusal_has_its_own_code(assignable_users):
    make_user('pat', group=assignable_users)
    make_user('outsider')
    make_user('gone', group=assignable_users, active=False)

    assert assignment.validate_assignment(PROJECT, username='pat')['ok'] is True
    codes = {name: assignment.validate_assignment(PROJECT, username=name)['code']
             for name in ('outsider', 'gone', 'nobody')}
    assert codes == {
        'outsider': assignment.USER_NOT_ASSIGNABLE,
        'gone': assignment.USER_INACTIVE,
        'nobody': assignment.UNKNOWN_USER,
    }
    assert len(set(codes.values())) == 3


def test_req02_the_assign_command_applies_the_same_three_refusals(assignable_users):
    make_user('pat', group=assignable_users)
    make_user('ci-bot')  # a service account: not in the group
    make_user('gone', group=assignable_users, active=False)
    item_id = new_item()

    command_consumer._handler(assign_command(item_id, assigneeUser='pat'))
    assert WorkItem.objects.get(id=item_id).assignee_user.username == 'pat'

    for username, code in (('ci-bot', 'USER_NOT_ASSIGNABLE'), ('gone', 'USER_INACTIVE'),
                           ('nobody', 'UNKNOWN_USER')):
        with pytest.raises(store.AssignmentRejectedError) as excinfo:
            command_consumer._handler(assign_command(item_id, assigneeUser=username))
        assert excinfo.value.result['code'] == code
        assert WorkItem.objects.get(id=item_id).assignee_user.username == 'pat'


# ---------------------------------------------------------------------------
# REQ-03 — every assignment write is validated, creation included
# ---------------------------------------------------------------------------

def test_req03_the_create_command_refuses_an_unregistered_agent_or_a_service_account_and_writes_no_row(
        assignable_users):
    make_user('ci-bot')
    make_user('pat', group=assignable_users)

    for bad in ({'assigneeAgentId': 'ghost-agent'}, {'assigneeUser': 'ci-bot'}):
        item_id = uuid.uuid4()
        envelope = command({'command': 'create', 'actor': 'refinement-agent',
                            'input': {'id': str(item_id), 'project': PROJECT, 'type': 'task',
                                      'displayName': 'X', **bad}})
        with pytest.raises(store.AssignmentRejectedError):
            command_consumer._handler(envelope)
        assert not WorkItem.objects.filter(id=item_id).exists()
        assert not WorkItemHistory.objects.filter(work_item_id=item_id).exists()
        assert not OutboxEvent.objects.filter(work_item_id=item_id).exists()

    good_id = uuid.uuid4()
    command_consumer._handler(command({'command': 'create', 'actor': 'refinement-agent', 'input': {
        'id': str(good_id), 'project': PROJECT, 'type': 'task', 'displayName': 'X',
        'assigneeAgentId': 'backend-agent', 'assigneeUser': 'pat'}}))
    item = WorkItem.objects.get(id=good_id)
    assert (item.assignee_agent_id, item.assignee_user.username) == ('backend-agent', 'pat')
    assert user_history(good_id) == [(None, 'pat', 'refinement-agent')]


def test_req03_the_admin_add_refuses_an_unregistered_agent_or_a_service_account_and_writes_no_row(
        assignable_users):
    client = superuser_client()
    ci_bot = make_user('ci-bot')
    pat = make_user('pat', group=assignable_users)

    for bad in ({'assignee_agent_id': 'ghost-agent'}, {'assignee_user': str(ci_bot.pk)}):
        item_id = uuid.uuid4()
        resp = client.post('/django-admin/workitems/workitem/add/', data=admin_form({'id': str(item_id), **bad}))
        assert not WorkItem.objects.filter(id=item_id).exists(), bad
        assert any('rejected' in m for m in flashed(resp)), flashed(resp)

    for good in ({'assignee_agent_id': 'backend-agent'}, {'assignee_user': str(pat.pk)}):
        item_id = uuid.uuid4()
        resp = client.post('/django-admin/workitems/workitem/add/', data=admin_form({'id': str(item_id), **good}))
        assert resp.status_code == 302
        assert WorkItem.objects.filter(id=item_id).exists(), (good, flashed(resp))
    assert WorkItem.objects.get(id=item_id).assignee_user_id == pat.pk
    assert user_history(item_id) == [(None, 'pat', 'operator')]


def test_req03_story_intake_creation_is_validated_too(clean_db):
    """I-54: story intake creates with `assigneeAgentId: 'refinement-agent'`;
    REQ-03's validation now applies to it. In a project whose agents include
    it, creation succeeds; in one with no configuration, it is refused."""
    ok_id = uuid.uuid4()
    store.create_work_item({'id': ok_id, 'project': PROJECT, 'type': 'story', 'displayName': 'Intake',
                            'assigneeAgentId': 'refinement-agent'},
                           actor='intake', origin=write_gate.Origins.JIRA_WEBHOOK)
    assert WorkItem.objects.get(id=ok_id).assignee_agent_id == 'refinement-agent'

    refused_id = uuid.uuid4()
    with pytest.raises(store.AssignmentRejectedError) as excinfo:
        store.create_work_item({'id': refused_id, 'project': UNCONFIGURED_PROJECT, 'type': 'story',
                                'displayName': 'Intake', 'assigneeAgentId': 'refinement-agent'},
                               actor='intake', origin=write_gate.Origins.JIRA_WEBHOOK)
    assert excinfo.value.result['code'] == assignment.UNKNOWN_PROJECT
    assert not WorkItem.objects.filter(id=refused_id).exists()


# ---------------------------------------------------------------------------
# REQ-04 — setting and clearing the User Assignee
# ---------------------------------------------------------------------------

def test_req04_assign_a_user_then_another_then_clear_three_history_rows_and_three_events(assignable_users):
    make_user('pat', group=assignable_users)
    make_user('sam', group=assignable_users)
    item_id = new_item(assigneeAgentId='backend-agent')
    client = Client()

    command_consumer._handler(assign_command(item_id, assigneeUser='pat'))
    assert client.get(f'/work-items/{item_id}').json()['assignee_user'] == 'pat'
    command_consumer._handler(assign_command(item_id, assigneeUser='sam'))
    command_consumer._handler(assign_command(item_id, assigneeUser=None))

    assert user_history(item_id) == [
        (None, 'pat', 'scrummaster'), ('pat', 'sam', 'scrummaster'), ('sam', None, 'scrummaster'),
    ]
    events = assigned_events(item_id)
    assert [(e['assigneeUser'], e['previousUser']) for e in events] == [('pat', None), ('sam', 'pat'), (None, 'sam')]
    assert all(e['assigneeAgentId'] == 'backend-agent' for e in events), 'the agent assignee rides along unchanged'

    item = WorkItem.objects.get(id=item_id)
    assert item.assignee_agent_id == 'backend-agent'
    assert not WorkItemHistory.objects.filter(work_item_id=item_id, field='assignee_agent_id') \
        .exclude(old_value=None).exists(), 'no agent change was recorded'

    body = client.get(f'/work-items/{item_id}', {'full': 'true'}).json()
    assert body['assignee_user'] is None
    assert body['assignee_agent_id'] == 'backend-agent'


def test_req04_an_agent_reassignment_leaves_the_user_assignee(assignable_users):
    make_user('pat', group=assignable_users)
    item_id = new_item(assigneeUser='pat')

    command_consumer._handler(assign_command(item_id, agentId='backend-agent'))

    item = WorkItem.objects.get(id=item_id)
    assert (item.assignee_agent_id, item.assignee_user.username) == ('backend-agent', 'pat')
    assert user_history(item_id) == [(None, 'pat', 'tester')], 'only the creation set the user'
    assert assigned_events(item_id)[-1] == {
        'id': str(item_id), 'assigneeAgentId': 'backend-agent', 'previous': None,
        'assigneeUser': 'pat', 'previousUser': 'pat',
    }


def test_req04_the_admin_sets_and_clears_the_user_assignee_through_the_store(assignable_users):
    client = superuser_client()
    pat = make_user('pat', group=assignable_users)
    item_id = new_item(assigneeAgentId='backend-agent')
    change = f'/django-admin/workitems/workitem/{item_id}/change/'

    resp = client.post(change, data=change_form(item_id, {'assignee_user': str(pat.pk)}))
    assert resp.status_code == 302, flashed(resp)
    assert WorkItem.objects.get(id=item_id).assignee_user_id == pat.pk

    resp = client.post(change, data=change_form(item_id, {'assignee_user': ''}))
    assert resp.status_code == 302, flashed(resp)
    assert WorkItem.objects.get(id=item_id).assignee_user_id is None, 'a clear is applied, not dropped'

    assert user_history(item_id) == [(None, 'pat', 'operator'), ('pat', None, 'operator')]
    assert [(e['assigneeUser'], e['previousUser']) for e in assigned_events(item_id)] == [('pat', None), (None, 'pat')]
    assert WorkItem.objects.get(id=item_id).assignee_agent_id == 'backend-agent'


def _item_holding_a_user_in_a_tracker_mode_project(assignable_users, external_key):
    make_user('pat', group=assignable_users)
    make_user('sam', group=assignable_users)
    item_id = new_item(externalKey=external_key, assigneeAgentId='backend-agent', assigneeUser='pat')
    project_config.set_mode(PROJECT, 'jira')
    return item_id


def test_req04_not_in_local_mode_setting_a_user_is_refused_pushes_nothing_and_leaves_one_comment(
        assignable_users, permissive_jira):
    item_id = _item_holding_a_user_in_a_tracker_mode_project(assignable_users, 'HW-1')

    with pytest.raises(write_gate.WriteGateRejectedError):
        command_consumer._handler(assign_command(item_id, assigneeUser='sam'))

    item = WorkItem.objects.get(id=item_id)
    assert (item.assignee_agent_id, item.assignee_user.username) == ('backend-agent', 'pat'), 'no assignee changed'
    assert requests_to('PUT', '/issue/HW-1') == [], 'no assignment was pushed'
    texts = posted_comment_texts()
    assert len(texts) == 1 and 'assign rejected' in texts[0], texts
    assert WorkItemComment.objects.count() == 0, 'the comment path posts it and records nothing'


def test_req04_not_in_local_mode_clearing_a_user_is_refused_and_the_user_is_kept(assignable_users, permissive_jira):
    item_id = _item_holding_a_user_in_a_tracker_mode_project(assignable_users, 'HW-2')

    with pytest.raises(write_gate.WriteGateRejectedError):
        command_consumer._handler(assign_command(item_id, assigneeUser=None))

    assert WorkItem.objects.get(id=item_id).assignee_user.username == 'pat'
    assert requests_to('PUT', '/issue/HW-2') == []
    assert len(posted_comment_texts()) == 1
    assert WorkItemComment.objects.count() == 0

    # Back in local mode, the clear is accepted.
    project_config.set_mode(PROJECT, 'local')
    command_consumer._handler(assign_command(item_id, assigneeUser=None))
    assert WorkItem.objects.get(id=item_id).assignee_user_id is None


def test_req04_not_in_local_mode_an_item_without_an_external_key_posts_nothing_and_records_one_failure(
        assignable_users, permissive_jira):
    make_user('pat', group=assignable_users)
    item_id = new_item()
    project_config.set_mode(PROJECT, 'jira')

    with pytest.raises(write_gate.WriteGateRejectedError):
        command_consumer._handler(assign_command(item_id, assigneeUser='pat'))

    assert WorkItem.objects.get(id=item_id).assignee_user_id is None
    assert posted_comment_texts() == []
    assert WebhookFailure.objects.filter(work_item_id=item_id).count() == 1
    assert WorkItemComment.objects.count() == 0


# ---------------------------------------------------------------------------
# REQ-07 — "Assigned to me"
# ---------------------------------------------------------------------------

def _signed_in_person(username, group) -> tuple:
    person = make_user(username, group=group, password='password123', staff=True)
    person.user_permissions.add(Permission.objects.get(codename='view_workitem'))
    give_second_factor(person)
    client = Client()
    assert client.login(username=username, password='password123')
    return person, client


def test_req07_assigned_to_me_lists_only_the_signed_in_persons_items_whatever_their_status(assignable_users):
    make_user('bea', group=assignable_users)
    _, client = _signed_in_person('ada', assignable_users)

    ada_items = {new_item(assigneeUser='ada'), new_item(assigneeUser='ada', status='done'),
                 new_item(assigneeUser='ada', assigneeAgentId='backend-agent', status='in-progress')}
    new_item(assigneeUser='bea')
    new_item(assigneeAgentId='backend-agent')

    changelist = '/django-admin/workitems/workitem/'
    page = client.get(changelist, {'assigned_to_me': 'yes'})
    assert page.status_code == 200
    assert {row.id for row in page.context['cl'].result_list} == ada_items
    assert 'Assigned to me' in page.content.decode()
    assert 'User assignee' in page.content.decode(), 'the column'

    everything = client.get(changelist)
    assert len(everything.context['cl'].result_list) == 5

    listed = Client().get('/work-items', {'assigneeUser': 'ada'}).json()
    assert {uuid.UUID(row['id']) for row in listed} == ada_items
    assert {row['assignee_user'] for row in listed} == {'ada'}


# ---------------------------------------------------------------------------
# REQ-13 — the rejection comment: reason, permitted agents, recovery
# ---------------------------------------------------------------------------

AGENT_CASES = [
    # (code, project, requested agent, expected permitted line)
    (assignment.UNKNOWN_AGENT, PROJECT, 'ghost-agent',
     'Permitted agents for this project: refinement-agent, backend-agent'),
    (assignment.AGENT_NOT_AVAILABLE, PROJECT, 'frontend-agent',
     'Permitted agents for this project: refinement-agent, backend-agent'),
    (assignment.UNKNOWN_PROJECT, UNCONFIGURED_PROJECT, 'backend-agent',
     'Permitted agents for this project: (none configured)'),
]


@pytest.mark.parametrize('code, project, requested, permitted_line', AGENT_CASES, ids=[c[0] for c in AGENT_CASES])
def test_req13_an_agent_rejection_carries_reason_permitted_agents_and_recovery(
        clean_db, code, project, requested, permitted_line):
    item_id = new_item(project=project)
    envelope = command({'command': 'assign', 'actor': 'scrummaster', 'workItemId': str(item_id),
                        'agentId': requested}, project=project)

    for _ in range(2):  # a redelivery leaves no second comment
        with pytest.raises(store.AssignmentRejectedError) as excinfo:
            command_consumer._handler(envelope)
        assert excinfo.value.result['code'] == code

    [body] = bodies_for(item_id)
    lines = body.split('\n')
    reason = next(line for line in lines if line.startswith('Reason: '))
    assert f'"{requested}"' in reason
    assert permitted_line in lines
    assert any(line.startswith('Recovery: ') for line in lines)
    assert lines.index(permitted_line) < next(i for i, line in enumerate(lines) if line.startswith('Recovery: '))


USER_CASES = [
    (assignment.UNKNOWN_USER, 'nobody'),
    (assignment.USER_INACTIVE, 'gone'),
    (assignment.USER_NOT_ASSIGNABLE, 'ci-bot'),
]


@pytest.mark.parametrize('code, requested', USER_CASES, ids=[c[0] for c in USER_CASES])
def test_req13_a_user_rejection_carries_reason_and_recovery_names_the_group_and_lists_no_users(
        assignable_users, code, requested):
    make_user('pat', group=assignable_users)   # assignable, and must not be listed
    make_user('gone', group=assignable_users, active=False)
    make_user('ci-bot')
    item_id = new_item()
    envelope = assign_command(item_id, assigneeUser=requested)

    for _ in range(2):
        with pytest.raises(store.AssignmentRejectedError) as excinfo:
            command_consumer._handler(envelope)
        assert excinfo.value.result['code'] == code

    [body] = bodies_for(item_id)
    lines = body.split('\n')
    reason = next(line for line in lines if line.startswith('Reason: '))
    assert f'"{requested}"' in reason
    recovery = next(line for line in lines if line.startswith('Recovery: '))
    assert '"assignable-users"' in recovery
    assert 'Permitted agents' not in body
    assert 'pat' not in body, 'a user rejection lists no users'


def test_req13_a_rejected_decomposition_lists_the_subtasks_with_reason_permitted_agents_and_recovery(clean_db):
    parent_id = new_item()
    ghost, unavailable = str(uuid.uuid4()), str(uuid.uuid4())
    envelope = command({'command': 'materializeDecomposition', 'actor': 'refinement-agent',
                        'message': {'parentWorkItemId': str(parent_id), 'subtasks': [
                            {'id': ghost, 'displayName': 'Haunt', 'agent': 'ghost-agent', 'Blocked By': []},
                            {'id': unavailable, 'displayName': 'Form', 'agent': 'frontend-agent', 'Blocked By': []},
                            {'id': str(uuid.uuid4()), 'displayName': 'Fine', 'agent': 'backend-agent',
                             'Blocked By': []},
                        ]}})

    for _ in range(2):
        with pytest.raises(Exception) as excinfo:
            command_consumer._handler(envelope)
        assert excinfo.value.code == 'MATERIALIZATION_VALIDATION_ERROR'

    [body] = bodies_for(parent_id)
    lines = body.split('\n')
    assert any(line.startswith('Rejected subtasks: ') and ghost in line and unavailable in line for line in lines)
    reason = next(line for line in lines if line.startswith('Reason: '))
    assert ghost in reason and '"ghost-agent" is not an agent provided by any installed module' in reason
    assert unavailable in reason and '"frontend-agent" is a registered agent but is not enabled' in reason
    assert 'Permitted agents for this project: refinement-agent, backend-agent' in lines
    assert any(line.startswith('Recovery: ') for line in lines)
    assert WorkItem.objects.count() == 1, 'nothing was created'


def test_req13_a_decomposition_entry_with_no_code_names_the_entry(clean_db):
    """I-29 — an entry carrying no reason code still gets a reason that names
    it and its requested agent."""
    err = type('Err', (Exception,), {})('rejected')
    err.rejected = [{'subtaskId': 's-1', 'displayName': 'Old', 'requestedAgent': 'x-agent'}]
    err.permitted_agents = ['backend-agent']

    lines = command_consumer._rejection_detail(err)

    reason = next(line for line in lines if line.startswith('Reason: '))
    assert 's-1' in reason and '"Old"' in reason and '"x-agent"' in reason
