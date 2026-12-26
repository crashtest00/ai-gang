"""Following the owners: the reads, catch-up, lag, deletion and rebuild
(Record Graph REQ-01, REQ-09, REQ-10, REQ-11), through the real driver, store,
endpoint and consumer."""

import threading
from pathlib import Path

import pytest
from django.conf import settings as django_settings
from django.core.management import call_command
from django.db import connections

from index.models import IndexUnit
from semantics import records
from semantics.models import RecordCursor, RecordMirror
from semantics.records.events import GROUP, RecordConsumer, catch_ups_for
from semantics.records.follow import RecordFollower
from tests.extraction_support import REDIS_TEST_URL, wait_for
from tests.test_semantics_records_support import (  # noqa: F401 - fixtures
    SQUASH, STREAM, LoopbackCore, _production_cache_is_fresh, aig, meta_core, records_env, rlayer, stream_client)

pytestmark = pytest.mark.django_db(transaction=True)

WI = 'urn:vertair:work-item:'


def _store_text(layer) -> str:
    return '\n'.join(f'{q.subject} {q.predicate} {q.object} {q.graph_name}' for q in layer.store)


# --- REQ-01 ----------------------------------------------------------------------------------------

def test_the_record_graph_is_derived_without_v6s_index_and_without_a_connection_to_cores_database(rlayer):
    core = rlayer.loopback
    wi = core.work_item()
    comment = core.comment(wi)
    core.artifact(wi, 'commit', SQUASH)
    core.task(wi, [('m', None)])
    IndexUnit.objects.all().delete()                  # V6's index holds nothing, and its indexer is not running
    rlayer.settle()
    assert rlayer.objects(WI + wi, 'hasComment') == {f'urn:vertair:comment:{comment}'}
    assert len(rlayer.objects(WI + wi, 'hasTask')) == 1
    assert IndexUnit.objects.count() == 0
    # Memory holds one database connection configuration, its own, and no module of the record graph opens one.
    assert list(django_settings.DATABASES) == ['default'] and django_settings.DATABASES['default']['NAME'] != 'workitem'
    package = Path(records.__file__).parent
    text = '\n'.join(p.read_text() for p in package.glob('*.py'))
    for forbidden in ('psycopg', 'connections[', 'index.models', 'IndexUnit', 'import requests', 'smtplib', 'socket.'):
        assert forbidden not in text, forbidden


def test_every_class_is_read_through_its_owners_enumeration_and_nothing_else(rlayer):
    core = rlayer.loopback
    wi = core.work_item()
    core.comment(wi)
    rlayer.archive.session('s-1')
    rlayer.settle()
    assert {path for path, _cursor in core.reads} >= {'/work-items/changes', '/work-item-comments/changes',
                                                      '/work-item-artifacts/changes', '/a2a/tasks'}
    assert {path for path, _cursor in core.reads if path.startswith(('/work-', '/a2a'))} <= {
        '/work-items/changes', '/work-item-comments/changes', '/work-item-artifacts/changes', '/a2a/tasks'}


def test_no_record_content_leaves_the_deployment_during_a_rebuild(rlayer, monkeypatch):
    """REQ-11 in the suite: a rebuild opens connections only to the owners' configured addresses."""
    import socket
    core = rlayer.loopback
    wi = core.work_item()
    core.comment(wi)
    rlayer.settle()
    seen = []
    original = socket.socket.connect

    def watch(self, address):
        if isinstance(address, tuple):
            seen.append(address[0])
        return original(self, address)

    monkeypatch.setattr(socket.socket, 'connect', watch)
    rlayer.follower.reset()
    rlayer.semantics.rebuild()
    assert seen and set(seen) <= {'127.0.0.1', 'localhost', '::1'}, seen


# --- REQ-09 -----------------------------------------------------------------------------------------

def test_a_change_is_derived_when_the_owner_first_returns_it_and_replaces_its_earlier_statements(rlayer):
    core = rlayer.loopback
    parent, other = core.work_item(), core.work_item()
    wi = core.work_item(parent=parent)
    rlayer.settle()
    assert rlayer.objects(WI + wi, 'parentWorkItem') == {WI + parent}
    core.work_items[wi]['parent_id'] = other
    core._touch(wi)
    rlayer.settle()
    assert rlayer.objects(WI + wi, 'parentWorkItem') == {WI + other}


def test_after_downtime_the_follow_reads_on_from_the_cursor_it_last_completed(rlayer):
    core = rlayer.loopback
    wi = core.work_item()
    core.comment(wi)
    rlayer.settle()
    assert RecordCursor.objects.get(name='core:work_items').cursor != ''
    # memory-semantics stops; while it is down a comment and a delivery artifact are written.
    rlayer.endpoint.close()
    comment = core.comment(wi)
    row = core.artifact(wi, 'commit', SQUASH)
    core.reads.clear()
    # It starts again: a new follower (a new process), the same database, the same store.
    rlayer.follower = RecordFollower()
    rlayer.registry.sources[:] = [s for s in rlayer.registry.sources if s.name != 'records']
    records.register(rlayer.registry, rlayer.follower)
    rlayer.semantics.registry = rlayer.registry
    rlayer.endpoint = type(rlayer.endpoint)(rlayer.semantics, '127.0.0.1', 0).start()
    rlayer.url = f'http://127.0.0.1:{rlayer.endpoint.port}'
    rlayer.follower.catch_up()
    rlayer.derive()
    assert f'urn:vertair:comment:{comment}' in rlayer.objects(WI + wi, 'hasComment')
    assert f'urn:vertair:commit:{SQUASH}' in rlayer.objects(WI + wi, 'produced')
    work_item_reads = [cursor for path, cursor in core.reads if path == '/work-items/changes']
    assert work_item_reads and all(cursor != '' for cursor in work_item_reads), core.reads
    assert RecordMirror.objects.filter(kind='delivery_artifact', key=row).exists()


def test_a_cursor_the_session_listing_refuses_is_read_in_full(rlayer):
    archive = rlayer.archive
    kept = archive.session('kept')
    rlayer.settle()
    archive.rebuilt()                            # Memory's database was rebuilt: every cursor is refused
    archive.sessions.pop(kept)
    fresh = archive.session('fresh')
    rlayer.settle()
    assert set(RecordMirror.objects.filter(kind='session').values_list('key', flat=True)) == {fresh}
    assert rlayer.rows('SELECT ?s WHERE { ?s a aig:Session }') == [{'s': f'urn:vertair:session:{fresh}'}]


def test_while_derivation_is_paused_a_query_reports_possible_incompleteness(rlayer):
    core = rlayer.loopback
    wi = core.work_item()
    rlayer.settle()
    ask = 'ASK { ?s ?p ?o }'
    assert rlayer.sparql(ask).incomplete is False
    comment = core.comment(wi)           # derivation (the loop's step) does not run, and nothing has read it
    lagging = rlayer.sparql(ask)
    assert lagging.incomplete is True and 'not read yet' in lagging.headers['Vertair-Incomplete-Reasons']
    rlayer.follower.catch_up()           # read into the mirror, still not derived
    assert rlayer.sparql(ask).incomplete is True
    rlayer.derive()
    assert rlayer.sparql(ask).incomplete is False
    assert rlayer.objects(WI + wi, 'hasComment') == {f'urn:vertair:comment:{comment}'}


def test_an_owner_that_cannot_be_read_makes_results_possibly_incomplete(rlayer):
    rlayer.settle()
    rlayer.loopback.down = True
    reply = rlayer.sparql('ASK { ?s ?p ?o }')
    assert reply.incomplete is True and 'cannot be read' in reply.headers['Vertair-Incomplete-Reasons']
    rlayer.loopback.down = False
    assert rlayer.sparql('ASK { ?s ?p ?o }').incomplete is False


def test_dropping_and_rebuilding_the_store_restores_every_statement_from_the_records_alone(rlayer):
    core, archive = rlayer.loopback, rlayer.archive
    document = rlayer.upload_fixture()
    items = []
    for n in range(3):
        wi = core.work_item(spec=(document, 'REQ-03'))
        core.comment(wi)
        core.artifact(wi, 'pull_request', f'https://github.com/acme/app/pull/{n}')
        core.artifact(wi, 'commit', f'{n}{SQUASH[1:]}', pull_request_ref=f'https://github.com/acme/app/pull/{n}')
        session = archive.session(prs=[f'https://github.com/acme/app/pull/{n}'], commits=[f'{n}{SQUASH[1:8]}'])
        core.task(wi, [(f'm-{n}', session)])
        items.append(wi)
    core.work_item(spec=('00000000-0000-0000-0000-000000000000', 'REQ-01'))      # a diagnostic too
    rlayer.settle()
    before = {wi: rlayer.trace(WI + wi) for wi in items}
    diagnostics = rlayer.run('check')
    assert all(before.values()) and len(diagnostics) == 1
    rlayer.follower.reset()                    # rebuild_semantics: the mirror and cursors are emptied too
    assert RecordMirror.objects.count() == 0
    rlayer.cache.catch_up()
    rlayer.follower.catch_up()
    rlayer.semantics.rebuild()
    rlayer.endpoint.sync()
    assert {wi: rlayer.trace(WI + wi) for wi in items} == before
    assert rlayer.run('check') == diagnostics


# --- REQ-10 -----------------------------------------------------------------------------------------

def _names(layer, *ids) -> list:
    text = _store_text(layer)
    return [i for i in ids if i in text]


def test_a_deleted_comment_and_delivery_artifact_leave_the_graph_even_when_their_event_is_missed(rlayer):
    core = rlayer.loopback
    wi = core.work_item()
    comment, other = core.comment(wi), core.comment(wi)
    row = core.artifact(wi, 'ci_build', 'https://ci.example/job/app/1')
    rlayer.settle()
    assert _names(rlayer, comment, 'job/app/1') == [comment, 'job/app/1']
    core.delete_comment(comment)
    core.delete_artifact(row)
    rlayer.settle()                                   # no event was read: the work item's read says they are gone
    assert _names(rlayer, comment, row, 'job/app/1') == []
    assert rlayer.objects(WI + wi, 'hasComment') == {f'urn:vertair:comment:{other}'}
    assert rlayer.trace(WI + wi) and all(r['to'] != f'urn:vertair:comment:{comment}'
                                                for r in rlayer.trace(WI + wi))


def test_a_deleted_work_item_and_a_deleted_link_leave_the_graph(rlayer):
    core = rlayer.loopback
    a, b = core.work_item(), core.work_item()
    link = core.link(a, b)
    comment = core.comment(b)
    rlayer.settle()
    assert rlayer.objects(WI + a, 'linkedWorkItem') == {WI + b}
    core.delete_link(link)
    rlayer.settle()
    assert rlayer.objects(WI + a, 'linkedWorkItem') == set() and _names(rlayer, link) == []
    rlayer.follower.apply_deletion({'recordClass': 'work_item', 'id': b, 'workItemId': b})
    core.delete_work_item(b)
    rlayer.settle()
    assert _names(rlayer, b, comment) == []


def test_core_s_deletion_event_removes_the_record_before_the_next_read(rlayer, stream_client):
    core = rlayer.loopback
    wi = core.work_item()
    comment = core.comment(wi)
    rlayer.settle()
    consumer = RecordConsumer(rlayer.follower, REDIS_TEST_URL, 'test')
    core.delete_comment(comment)
    core.publish(stream_client, 'work_item.record_deleted',
                 {'recordClass': 'comment', 'id': comment, 'workItemId': wi, 'deletedBy': 'admin'})
    assert consumer.poll(block_ms=0) == 1
    assert not RecordMirror.objects.filter(kind='comment', key=comment).exists()
    rlayer.derive()
    assert _names(rlayer, comment) == []
    assert stream_client.xpending(STREAM, GROUP)['pending'] == 0


# --- the consumer -----------------------------------------------------------------------------------------

def test_an_event_asks_for_a_catch_up_of_the_classes_it_can_have_changed(rlayer, stream_client):
    core = rlayer.loopback
    wi = core.work_item()
    rlayer.settle()
    consumer = RecordConsumer(rlayer.follower, REDIS_TEST_URL, 'test')
    consumer.poll(block_ms=0)
    comment = core.comment(wi)
    core.publish(stream_client, 'work_item.comment_added', {'id': comment})
    assert wait_for(lambda: consumer.poll(block_ms=100) or RecordMirror.objects.filter(
        kind='comment', key=comment).exists(), 10)
    rlayer.derive()
    assert rlayer.objects(WI + wi, 'hasComment') == {f'urn:vertair:comment:{comment}'}
    assert catch_ups_for('a2a.message_recorded') == {'core:a2a_tasks'}
    assert catch_ups_for('something.new') == set(records.follow.CORE_READS)


def test_an_entry_read_while_core_is_down_stays_pending_and_is_read_again(rlayer, stream_client):
    core = rlayer.loopback
    wi = core.work_item()
    rlayer.settle()
    consumer = RecordConsumer(rlayer.follower, REDIS_TEST_URL, 'test')
    consumer.poll(block_ms=0)
    comment = core.comment(wi)
    core.publish(stream_client, 'work_item.comment_added', {'id': comment})
    core.down = True
    with pytest.raises(Exception, match='503'):
        consumer.poll(block_ms=100)
    assert stream_client.xpending(STREAM, GROUP)['pending'] == 1
    core.down = False
    assert wait_for(lambda: consumer.poll(block_ms=100) or RecordMirror.objects.filter(
        kind='comment', key=comment).exists(), 10)
    assert stream_client.xpending(STREAM, GROUP)['pending'] == 0


def test_the_group_is_the_records_own(rlayer, stream_client):
    from semantics.declarations.events import GROUP as METADATA_GROUP
    assert GROUP == 'memory-semantics-records' and GROUP not in ('memory-indexer', METADATA_GROUP)


# --- the commands ------------------------------------------------------------------------------------------

def test_run_semantics_derives_the_records_and_rebuild_semantics_restores_them(records_env, tmp_path, settings):
    from pyoxigraph import Store

    from semantics.derivation import REGISTRY
    from tests.test_semantics_declarations_support import reset_core_cache
    core, _archive = records_env
    wi = core.work_item()
    comment = core.comment(wi)
    settings.MEMORY_SEMANTICS_STORE = str(tmp_path / 'command-store')
    records.FOLLOWER.reset()
    call_command('run_semantics', '--once')
    reset_core_cache()

    def holds():
        store = Store.read_only(str(tmp_path / 'command-store'))
        try:
            return {(q.subject.value, q.predicate.value, q.object.value) for q in store
                    if q.graph_name.value.startswith('urn:vertair:semantics:graph:')}
        finally:
            del store

    expected = (f'urn:vertair:work-item:{wi}', aig('hasComment'), f'urn:vertair:comment:{comment}')
    assert expected in holds()
    # Downtime: a comment is written, the process runs again and catches up from the stored cursor.
    again = core.comment(wi)
    core.reads.clear()
    call_command('run_semantics', '--once')
    reset_core_cache()
    assert (expected[0], expected[1], f'urn:vertair:comment:{again}') in holds()
    assert all(cursor != '' for path, cursor in core.reads if path == '/work-items/changes')
    before = holds()
    call_command('rebuild_semantics', stdout=type('W', (), {'write': lambda self, s: None})())
    reset_core_cache()
    assert holds() == before
    assert any(s.name == 'records' for s in REGISTRY.sources)


def test_rebuild_semantics_refuses_when_an_owner_cannot_be_read(records_env, tmp_path, settings):
    settings.MEMORY_SEMANTICS_STORE = str(tmp_path / 'refused-store')
    records_env[0].down = True
    with pytest.raises(Exception, match='could not be read'):
        call_command('rebuild_semantics', stdout=type('W', (), {'write': lambda self, s: None})())
    assert not (tmp_path / 'refused-store').exists()


def test_run_semantics_follows_events_while_it_runs(records_env, tmp_path, settings, stream_client):
    from pyoxigraph import Store
    core, _archive = records_env
    wi = core.work_item()
    settings.MEMORY_SEMANTICS_STORE = str(tmp_path / 'live-store')
    settings.MEMORY_SEMANTICS_FOLLOW_SECONDS = 0.2
    settings.MEMORY_INDEX_STREAM_DISCOVERY_SECONDS = 0.5
    settings.MEMORY_INDEX_ARCHIVE_FOLLOW_SECONDS = 0.5
    records.FOLLOWER.reset()
    stream_client.xadd(STREAM, {'data': '{"payload": {"eventType": "work_item.created"}}'})   # the stream exists

    def run():
        try:
            call_command('run_semantics', '--port', '0', max_seconds=14)
        finally:
            connections.close_all()

    runner = threading.Thread(target=run, daemon=True)
    runner.start()
    assert wait_for(lambda: stream_client.xinfo_groups(STREAM) and any(
        g['name'] == GROUP for g in stream_client.xinfo_groups(STREAM)), 20)
    comment = core.comment(wi)
    core.publish(stream_client, 'work_item.comment_added', {'id': comment})
    runner.join(40)
    assert not runner.is_alive()
    store = Store.read_only(str(tmp_path / 'live-store'))
    try:
        found = {q.object.value for q in store if q.graph_name.value.startswith('urn:vertair:semantics:graph:')}
    finally:
        del store
    assert f'urn:vertair:comment:{comment}' in found


def test_bf042_a_restore_asks_for_the_item_its_comments_and_its_artifacts():
    """BF-042: the semantic layer reads all three sources a restore stamps."""
    assert catch_ups_for('work_item.record_restored') == {
        'core:work_items', 'core:comments', 'core:delivery_artifacts'}
    assert catch_ups_for('work_item.status_changed') == {'core:work_items'}
