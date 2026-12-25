"""
writer-working-trees.md REQ-01, Core's side: a project's checkout has no lock.

The lock's name is not spelled here, because REQ-01's search must find it in
the migrations only.
"""

from __future__ import annotations

from django.apps import apps
from django.db import connection
from django.db.migrations.executor import MigrationExecutor

from workitems.models import RuntimeThread
from workitems.urls import urlpatterns

from tests.test_v101_threads import (  # noqa: F401 - threads_db is a fixture, used by name
    PROJECT, Runtime, threads_db, token_for, work_item,
)


def tables() -> set[str]:
    return set(connection.introspection.table_names())


def test_req01_the_migration_drops_the_lock_and_can_go_back_and_forward_again(threads_db):  # noqa: F811
    """0018 is applied; back to 0017, where a lock can be held; forward again."""
    task = work_item()
    Runtime(token_for(PROJECT)).start_step(task, messageId='m-1')
    threads = list(RuntimeThread.objects.values())
    before = tables()
    old = MigrationExecutor(connection)
    drop = old.loader.get_migration_by_prefix('workitems', '0018')
    [operation] = drop.operations
    back, forward = drop.dependencies, old.loader.graph.leaf_nodes('workitems')
    assert threads and back == [('workitems', '0017_comment_relayed_by')]
    try:
        old.migrate(back)
        lock = old.loader.project_state(back).apps.get_model('workitems', operation.name)
        assert tables() - before == {lock._meta.db_table}
        lock.objects.create(project=PROJECT, thread_id=task, holder='runtime-a')
        assert lock.objects.get().thread_id == task
    finally:
        MigrationExecutor(connection).migrate(forward)
    assert tables() == before
    assert list(RuntimeThread.objects.values()) == threads


def test_req01_core_has_no_lock_record_and_no_route_for_one():
    assert not [m.__name__ for m in apps.get_app_config('workitems').get_models() if 'lock' in m.__name__.lower()]
    assert not [str(p.pattern) for p in urlpatterns if 'lock' in str(p.pattern)]
