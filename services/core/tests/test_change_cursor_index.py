"""
corpus-indexing.md REQ-11, BF-040: migration 0022 adds an index on
``change_xid`` to each of the nine tables migration 0010 gives the column,
and going back removes them.

Each test reads ``pg_indexes``, the database's own list, so it proves the
index exists in the schema and not only in Django's migration state.
"""

from __future__ import annotations

import importlib

from django.db import connection
from django.db.migrations.executor import MigrationExecutor

change_cursor = importlib.import_module('workitems.migrations.0010_v61_enumeration_change_cursor')
change_cursor_index = importlib.import_module('workitems.migrations.0022_change_cursor_index')

INDEXES = {table: name for _model, table, name in change_cursor_index.CHANGE_CURSOR_INDEXES}


def change_xid_indexes() -> dict[str, str]:
    """Each named index on ``change_xid`` alone, by table: {table: indexdef}."""
    with connection.cursor() as cursor:
        cursor.execute(
            'SELECT tablename, indexname, indexdef FROM pg_indexes '
            "WHERE schemaname = current_schema() AND tablename = ANY(%s)",
            [list(INDEXES)],
        )
        rows = cursor.fetchall()
    return {table: indexdef for table, name, indexdef in rows if name == INDEXES[table]}


def test_bf040_the_index_covers_exactly_the_tables_0010_gives_the_column():
    assert len(change_cursor.TABLES) == 9
    assert set(INDEXES) == set(change_cursor.TABLES)


def test_bf040_every_change_cursor_table_has_its_change_xid_index(db):
    found = change_xid_indexes()
    missing = sorted(set(change_cursor.TABLES) - set(found))
    assert not missing, f'no change_xid index on {missing}'
    for table, indexdef in found.items():
        assert indexdef.endswith('(change_xid)'), f'{table}: {indexdef}'


def test_bf040_the_migration_can_be_reversed(clean_db):
    executor = MigrationExecutor(connection)
    migration = executor.loader.get_migration_by_prefix('workitems', '0022')
    back, forward = migration.dependencies, executor.loader.graph.leaf_nodes('workitems')
    assert back == [('workitems', '0021_decision_number')]
    try:
        executor.migrate(back)
        assert change_xid_indexes() == {}, 'going back drops every index'
    finally:
        MigrationExecutor(connection).migrate(forward)
    assert set(change_xid_indexes()) == set(change_cursor.TABLES)
