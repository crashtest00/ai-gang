"""
quota-aware-dispatch.md REQ-07 and delivery-monitoring.md REQ-08: a project's
activity. The command is driven through `command_consumer.handle_command`, and
the read through Core's real HTTP routes.
"""

from __future__ import annotations

import threading
import uuid
from datetime import datetime, timedelta, timezone

import pytest
from django.db import connection
from django.db.migrations.executor import MigrationExecutor
from django.db.utils import Error as DjangoDbError
from django.test import Client

from tests.test_library_app_support import bearer, csrf, issue, person
from workitems import store
from workitems.activity import record_activity
from workitems.command_consumer import handle_command, is_permanent_rejection
from workitems.envelope import Kind, build_envelope
from workitems.models import ProjectActivity

PROJECT = 'test-project'
ROUTE = f'/api/projects/{PROJECT}/activity'
START = datetime(2026, 12, 25, 12, 0, tzinfo=timezone.utc)
DETAIL = {'startedAt': '2026-12-25T12:00:00Z', 'nested': {'n': [1, None]}}


def command(*, project=PROJECT, **changes):
    """One command, with a fresh envelope id each time. A change to None
    leaves the field out."""
    payload = {'command': 'recordActivity', 'project': PROJECT, 'kind': 'dispatch-paused',
               'occurredAt': '2026-12-25T12:00:00.000Z', 'detail': DETAIL, 'sourceMessageId': 'pause-1:start',
               **changes}
    return build_envelope(Kind.WORK_ITEM_COMMAND, project,
                          payload={key: value for key, value in payload.items() if value is not None})


def row(minute, *, project=PROJECT, kind='delivery-unattributed'):
    return record_activity(project, kind, START + timedelta(minutes=minute), {'minute': minute}, str(uuid.uuid4()))


# ---------------------------------------------------------------- the command

def test_the_command_sent_twice_writes_one_row(clean_db):
    first, second = handle_command(command()), handle_command(command(detail={'other': True}))

    [written] = ProjectActivity.objects.all()
    assert (written.project, written.kind, written.occurred_at, written.detail, written.source_message_id) == (
        PROJECT, 'dispatch-paused', START, DETAIL, 'pause-1:start')
    assert first == {'deduped': False, 'id': str(written.id)}
    assert second == {'deduped': True, 'id': str(written.id)}


def test_a_command_with_no_source_message_id_is_keyed_by_its_envelope(clean_db):
    envelope = command(sourceMessageId=None)
    handle_command(envelope)
    handle_command(envelope)

    assert ProjectActivity.objects.get().source_message_id == envelope['messageId']


def test_two_writers_at_once_leave_one_row_and_raise_nothing(clean_db):
    barrier, results = threading.Barrier(4), []

    def write():
        try:
            barrier.wait(timeout=30)
            results.append(record_activity(PROJECT, 'k', START, {}, 'same')['deduped'])
        except Exception as err:  # noqa: BLE001 - reported by the assertion
            results.append(err)
        finally:
            connection.close()

    threads = [threading.Thread(target=write) for _ in range(4)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(timeout=60)

    assert sorted(results, key=str) == [False, True, True, True]
    assert ProjectActivity.objects.count() == 1


@pytest.mark.parametrize('kind', ['x', 'a kind nobody has declared', 'k' * 64])
def test_any_kind_of_at_most_64_characters_is_accepted(clean_db, kind):
    handle_command(command(kind=kind))
    assert ProjectActivity.objects.get().kind == kind


@pytest.mark.parametrize('changes', [
    {'kind': None}, {'kind': ''}, {'kind': '  '}, {'kind': 'k' * 65}, {'kind': 7},
    {'occurredAt': None}, {'occurredAt': 'yesterday'}, {'occurredAt': '2026-13-45T00:00:00Z'}, {'occurredAt': 5},
    {'detail': None}, {'detail': 'text'}, {'detail': []},
    {'sourceMessageId': 5}, {'project': 'another-project'},
], ids=str)
def test_a_malformed_command_is_refused_for_good_and_writes_nothing(clean_db, changes):
    with pytest.raises(store.ValidationError) as refused:
        handle_command(command(**changes))
    assert is_permanent_rejection(refused.value)
    assert ProjectActivity.objects.count() == 0


# ------------------------------------------------------------------ the table

@pytest.mark.parametrize('statement', ["UPDATE project_activity SET kind = 'x'", 'DELETE FROM project_activity'])
def test_the_database_refuses_to_change_or_delete_a_row(clean_db, statement):
    row(0)
    with pytest.raises(DjangoDbError, match='project_activity is append-only'):
        with connection.cursor() as cursor:
            cursor.execute(statement)
    assert ProjectActivity.objects.get().kind == 'delivery-unattributed'


def test_the_migration_adds_only_the_activity_table_and_can_go_back(clean_db):
    def tables():
        return set(connection.introspection.table_names())

    before = tables()
    executor = MigrationExecutor(connection)
    leaves = executor.loader.graph.leaf_nodes('workitems')
    migration = executor.loader.get_migration('workitems', '0019_project_activity')
    try:
        executor.migrate(migration.dependencies)
        without = tables()
        MigrationExecutor(connection).migrate([('workitems', migration.name)])
        assert tables() - without == {'project_activity'}
    finally:
        MigrationExecutor(connection).migrate(leaves)
    assert tables() == before
    row(0)
    with pytest.raises(DjangoDbError, match='append-only'):
        ProjectActivity.objects.all().delete()


# ------------------------------------------------------------------ the route

def test_the_route_answers_the_contract(clean_db):
    handle_command(command())
    response = person().get(ROUTE)

    assert response.status_code == 200
    assert response.json() == {'activity': [{
        'id': str(ProjectActivity.objects.get().id), 'kind': 'dispatch-paused',
        'occurredAt': '2026-12-25T12:00:00+00:00', 'detail': DETAIL,
    }]}


def test_the_route_answers_the_latest_20_rows_newest_first(clean_db):
    for minute in [*range(1, 25, 2), *range(0, 25, 2)]:
        row(minute)

    rows = person().get(ROUTE).json()['activity']
    assert [r['detail']['minute'] for r in rows] == list(range(24, 4, -1))


def test_the_route_answers_only_the_named_projects_rows_in_any_case(clean_db):
    row(1)
    row(2, project='Other-Project')
    client = person()

    assert [r['detail']['minute'] for r in client.get(ROUTE).json()['activity']] == [1]
    for name in ('other-project', 'Other-Project'):
        assert [r['detail']['minute'] for r in client.get(f'/api/projects/{name}/activity').json()['activity']] == [2]
    assert client.get('/api/projects/no-such-project/activity').json() == {'activity': []}


def test_a_caller_refused_by_the_work_items_read_is_refused_here(clean_db):
    row(1)
    agent = bearer(issue().token)
    without_permission = person('carol', permitted=False)
    for route in ('/api/work-items', ROUTE):
        anonymous = Client().get(route)
        assert anonymous.status_code == 401 and 'login' in anonymous.json()
        assert Client().get(route, headers=agent).status_code == 403
        assert without_permission.get(route).status_code == 403


def test_the_route_takes_only_get_and_refuses_a_name_that_cannot_be_stored(clean_db):
    client = person()
    response = client.post(ROUTE, headers={'X-CSRFToken': csrf(client)})
    assert response.status_code == 405 and response['Allow'] == 'GET'
    assert client.get('/api/projects/a%00b/activity').status_code == 400
