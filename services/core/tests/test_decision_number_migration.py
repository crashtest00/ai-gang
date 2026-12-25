"""
decision-card.md REQ-13, the migration: 0021 adds ``work_item.decision_number``
and numbers every work item that a ``records`` link points to, open or
closed, with or without a User Assignee, in order of ``created_at`` and then
``id``. No other work item gets a number. Going back drops the column.
"""

from __future__ import annotations

import uuid
from datetime import datetime, timedelta, timezone

from django.db import connection
from django.db.migrations.executor import MigrationExecutor

from workitems import store
from workitems.models import WorkItem

PROJECT = 'test-project'
START = datetime(2026, 12, 1, tzinfo=timezone.utc)


def item(created_at: datetime, *, item_id: uuid.UUID | None = None, status: str = 'proposed') -> str:
    item_id = str(item_id or uuid.uuid4())
    store.create_work_item({'id': item_id, 'project': PROJECT, 'type': 'task', 'displayName': 'an item',
                            'status': status}, actor='tester')
    WorkItem.objects.filter(id=item_id).update(created_at=created_at)
    return item_id


def columns() -> set[str]:
    with connection.cursor() as cursor:
        return {column.name for column in connection.introspection.get_table_description(cursor, 'work_item')}


def test_req13_the_migration_numbers_every_records_target_by_age_and_nothing_else(clean_db):
    # Three decisions, linked youngest first, so the order the links were made
    # in is not the order of age. Two share a created_at; the lower id wins.
    low, high = sorted([uuid.UUID(int=1 << 120), uuid.UUID(int=2 << 120)])
    oldest = item(START)
    tied_low = item(START + timedelta(days=1), item_id=low, status='done')
    tied_high = item(START + timedelta(days=1), item_id=high)
    decisions = [oldest, tied_low, tied_high]
    tasks = [item(START + timedelta(days=2)) for _ in decisions]
    for task, decision in reversed(list(zip(tasks, decisions))):
        store.create_link(task, decision, store.RECORDS_LINK_TYPE, actor='tester')
    store.create_link(tasks[1], oldest, store.RECORDS_LINK_TYPE, actor='tester')
    blocker, blocked = item(START - timedelta(days=1)), item(START - timedelta(days=1))
    store.create_link(blocker, blocked, 'blocks', actor='tester')
    # A second project, moved as the decisions' project filter test moves it.
    WorkItem.objects.filter(id=tied_high).update(project='another-project')

    old = MigrationExecutor(connection)
    migration = old.loader.get_migration_by_prefix('workitems', '0021')
    back, forward = migration.dependencies, old.loader.graph.leaf_nodes('workitems')
    assert back == [('workitems', '0020_work_item_parking')]
    try:
        old.migrate(back)
        assert 'decision_number' not in columns()
    finally:
        MigrationExecutor(connection).migrate(forward)
    assert 'decision_number' in columns()

    numbers = dict(WorkItem.objects.values_list('id', 'decision_number'))
    assert [numbers[uuid.UUID(decision)] for decision in decisions] == [1, 2, 3]
    assert {numbers[uuid.UUID(other)] for other in [*tasks, blocker, blocked]} == {None}

    # The next records link takes the next number.
    later, task = item(START + timedelta(days=3)), item(START + timedelta(days=3))
    store.create_link(task, later, store.RECORDS_LINK_TYPE, actor='tester')
    assert WorkItem.objects.get(id=later).decision_number == 4


def test_req13_the_column_is_nullable_and_unique():
    field = WorkItem._meta.get_field('decision_number')
    assert (field.null, field.unique, field.editable) == (True, True, False)
