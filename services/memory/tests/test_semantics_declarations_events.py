"""Following Core's metadata (Ontology Profile REQ-07's Core half; Document
Declarations REQ-01, REQ-03, REQ-04, REQ-08): notifications on the real
stream through the real consumer, catch-up through ``run_semantics`` itself,
and what neither does."""

import json
import threading
import time

import pytest
from django.core.management import call_command
from django.db import connections
from pyoxigraph import Store

from extraction.core_client import CoreUnavailable
from extraction.events import EventConsumer
from extraction.models import ExtractionJob
from semantics import declarations
from semantics.declarations.events import GROUP, STREAM, MetadataConsumer
from tests.extraction_support import REDIS_TEST_URL, wait_for
from tests.semantics_support import record, select
from tests.test_semantics_declarations_support import (  # noqa: F401 - fixtures
    HEADER, Layer, _production_cache_is_fresh, declared, layer, meta_core, reset_core_cache, stream)

pytestmark = pytest.mark.django_db(transaction=True)


def _consumer(layer):
    consumer = MetadataConsumer(layer.cache, REDIS_TEST_URL, 'test-consumer')
    consumer.ensure_group()
    return consumer


def _pending(stream_client):
    return stream_client.xpending(STREAM, GROUP)['pending']


def _type_of(layer, artifact):
    return [r['l'] for r in layer.query(
        f'SELECT ?l WHERE {{ <urn:aigang:artifact:{artifact}> dcterms:type ?c . ?c skos:prefLabel ?l }}')]


# --- notifications ---------------------------------------------------------------

def test_a_metadata_change_notification_makes_the_new_type_queryable(meta_core, layer, stream):
    artifact = meta_core.upload('Build Brief')
    consumer = _consumer(layer)
    layer.cache.catch_up()
    layer.settle()
    assert _type_of(layer, artifact) == ['Build Brief']
    meta_core.set_type(artifact, 'Feature Specification')
    stream.xadd(STREAM, meta_core.metadata_event(artifact))
    assert consumer.poll(block_ms=0) == 1
    layer.settle()
    assert _type_of(layer, artifact) == ['Feature Specification']
    assert _pending(stream) == 0


def test_a_type_row_notification_rereads_the_table(meta_core, layer, stream):
    consumer = _consumer(layer)
    layer.cache.catch_up()
    layer.settle()
    meta_core.add_type('Runbook')
    stream.xadd(STREAM, meta_core.type_event('Runbook'))
    consumer.poll(block_ms=0)
    layer.settle()
    assert [r['l'] for r in layer.query('SELECT ?l WHERE { ?c skos:prefLabel ?l ; skos:inScheme aig:documentTypes '
                                        'FILTER(?l = "Runbook") }')] == ['Runbook']


def test_an_upload_notification_counts_the_new_file_as_untyped(meta_core, layer, stream):
    consumer = _consumer(layer)
    layer.cache.catch_up()
    layer.settle()
    first, second = meta_core.upload(), meta_core.upload()
    stream.xadd(STREAM, meta_core.uploaded_event(first))
    stream.xadd(STREAM, meta_core.uploaded_event(second))
    consumer.poll(block_ms=0)
    layer.settle()
    assert layer.query('SELECT ?n WHERE { aig:library aig:untypedDocumentCount ?n }') == [{'n': '2'}]


def test_one_read_serves_every_notification_for_an_artifact_in_a_batch(meta_core, layer, stream):
    artifact = meta_core.upload('Build Brief')
    consumer = _consumer(layer)
    layer.cache.catch_up()
    reads = meta_core.record_reads[artifact]
    for _ in range(5):
        stream.xadd(STREAM, meta_core.metadata_event(artifact))
    assert consumer.poll(block_ms=0) == 5
    assert meta_core.record_reads[artifact] == reads + 1


def test_an_entry_is_not_acknowledged_while_core_cannot_be_read_and_is_applied_when_it_can(
        meta_core, layer, stream):
    artifact = meta_core.upload('Build Brief')
    consumer = _consumer(layer)
    layer.cache.catch_up()
    layer.settle()
    meta_core.set_type(artifact, 'Feature Specification')
    stream.xadd(STREAM, meta_core.metadata_event(artifact))
    meta_core.down = True
    with pytest.raises(CoreUnavailable):
        consumer.poll(block_ms=0)
    assert _pending(stream) == 1
    meta_core.down = False
    assert consumer.poll(block_ms=0) == 1
    layer.settle()
    assert _type_of(layer, artifact) == ['Feature Specification']
    assert _pending(stream) == 0


def test_a_restarted_consumer_reads_its_own_unacknowledged_entries_first(meta_core, layer, stream):
    artifact = meta_core.upload('Build Brief')
    consumer = _consumer(layer)
    layer.cache.catch_up()
    meta_core.set_type(artifact, 'Test Plan')
    stream.xadd(STREAM, meta_core.metadata_event(artifact))
    stream.xreadgroup(GROUP, 'test-consumer', {STREAM: '>'}, count=10)   # delivered, then the process stopped
    restarted = MetadataConsumer(layer.cache, REDIS_TEST_URL, 'test-consumer')
    assert restarted.poll(block_ms=0) == 1
    layer.settle()
    assert _type_of(layer, artifact) == ['Test Plan']


def test_a_group_created_after_catch_up_catches_up_again_before_it_reads(meta_core, layer, stream):
    """Redis was down at start: what was announced before the group existed
    is read from Core, not from the stream."""
    artifact = meta_core.upload('Build Brief')
    layer.cache.catch_up()
    meta_core.set_type(artifact, 'Test Plan')       # announced before the group exists
    consumer = MetadataConsumer(layer.cache, REDIS_TEST_URL, 'late')
    consumer.poll(block_ms=0)
    layer.settle()
    assert _type_of(layer, artifact) == ['Test Plan']


def test_the_extraction_consumers_skip_metadata_events_and_still_queue_uploads(meta_core, stream):
    """V6's consumer acknowledges and skips an entry that is not an upload
    (extraction/events.py), so Core's metadata events do not disturb it."""
    artifact = meta_core.upload()
    stream.xadd(STREAM, meta_core.metadata_event(artifact))
    stream.xadd(STREAM, meta_core.type_event('Runbook'))
    stream.xadd(STREAM, meta_core.uploaded_event(artifact))
    v6 = EventConsumer(REDIS_TEST_URL, 'v6-test')
    v6.poll(block_ms=0)                       # its own pending entries first
    assert v6.poll(block_ms=0) == 3
    assert [str(a) for a in ExtractionJob.objects.values_list('artifact_id', flat=True)] == [artifact]
    assert stream.xpending(STREAM, 'memory-extraction')['pending'] == 0


# --- what notifications do not cover --------------------------------------------------

def test_a_notification_the_relay_never_published_is_read_at_the_next_catch_up_and_not_before(
        meta_core, layer, stream):
    """A change Memory never read from the stream (made while
    memory-semantics was down beyond the stream's retention, or trimmed
    before it was read) is announced nowhere it can see. Nothing re-reads on a
    schedule (Ontology Profile REQ-07), so such a change is read by the next
    catch-up, which the next start of memory-semantics runs."""
    artifact = meta_core.upload('Build Brief')
    consumer = _consumer(layer)
    layer.cache.catch_up()
    layer.settle()
    meta_core.set_type(artifact, 'Feature Specification')     # announced nowhere
    for _ in range(3):
        consumer.poll(block_ms=0)
        layer.settle()
    assert _type_of(layer, artifact) == ['Build Brief']
    layer.cache.catch_up()                                      # the next start
    layer.settle()
    assert _type_of(layer, artifact) == ['Feature Specification']


def test_derivation_reads_nothing_from_core_once_it_has_caught_up(meta_core, layer):
    artifact = meta_core.upload('Feature Specification')
    record(artifact, HEADER.format(title='T', identifier='X-1', version='7.0'))
    layer.cache.catch_up()
    reads = dict(meta_core.record_reads)
    listings = meta_core.listings
    for _ in range(6):
        layer.semantics.step()
        time.sleep(0.01)
    assert meta_core.record_reads == reads and meta_core.listings == listings


# --- catch-up after downtime, and the commands -------------------------------------

def _read(path):
    store = Store.read_only(str(path))
    try:
        return select(store, '''PREFIX aig: <urn:aigang:ontology:> PREFIX dcterms: <http://purl.org/dc/terms/>
            SELECT ?s ?p ?o WHERE { ?s ?p ?o FILTER(?p IN (dcterms:type, aig:supersedes, aig:documentIdentifier,
                                                           aig:untypedDocumentCount)) }''')
    finally:
        del store


def test_run_semantics_catches_up_on_cores_metadata_after_downtime_without_a_single_notification(
        meta_core, tmp_path, settings):
    settings.MEMORY_SEMANTICS_STORE = str(tmp_path / 'store')
    a, b, c = meta_core.upload('Feature Specification'), meta_core.upload('Build Brief'), meta_core.upload()
    record(a, HEADER.format(title='A', identifier='A-ID', version='7.0'))
    call_command('run_semantics', '--once')
    reset_core_cache()                       # the process stopped
    # While it was down: a retype, a link, a new type row and a typed file.
    meta_core.set_type(b, 'Test Plan')
    meta_core.supersede(a, b)
    meta_core.add_type('Runbook')
    d = meta_core.upload('Runbook')
    call_command('run_semantics', '--once')
    rows = {(r['s'].rsplit(':', 1)[1], r['p'].replace('/', ':').rsplit(':', 1)[1], r['o'])
            for r in _read(tmp_path / 'store')}
    assert (b, 'type', 'urn:aigang:documentType:Test%20Plan') in rows
    assert (a, 'supersedes', f'urn:aigang:artifact:{b}') in rows
    assert (d, 'type', 'urn:aigang:documentType:Runbook') in rows
    assert ('library', 'untypedDocumentCount', '1') in rows
    assert (a, 'documentIdentifier', 'A-ID') in rows


def test_run_semantics_reports_a_core_it_cannot_read_and_derives_nothing(meta_core, tmp_path, settings):
    settings.MEMORY_SEMANTICS_STORE = str(tmp_path / 'store')
    meta_core.down = True
    with pytest.raises(Exception, match='could not be read'):
        call_command('run_semantics', '--once')
    assert not (tmp_path / 'store').exists()


def test_run_semantics_applies_a_notification_while_it_runs(meta_core, tmp_path, settings, stream):
    settings.MEMORY_SEMANTICS_STORE = str(tmp_path / 'store')
    settings.MEMORY_SEMANTICS_FOLLOW_SECONDS = 0.2
    artifact = meta_core.upload('Build Brief')
    def run():
        try:
            call_command('run_semantics', max_seconds=12)
        finally:
            connections.close_all()

    runner = threading.Thread(target=run, daemon=True)
    runner.start()
    assert wait_for(lambda: stream.exists(STREAM) and stream.xinfo_groups(STREAM), 20)
    assert wait_for(lambda: meta_core.record_reads.get(artifact), 20)
    time.sleep(1)
    meta_core.set_type(artifact, 'Feature Specification')
    stream.xadd(STREAM, meta_core.metadata_event(artifact))
    runner.join(30)
    assert not runner.is_alive()
    types = {r['o'] for r in _read(tmp_path / 'store') if r['s'].endswith(artifact)}
    assert 'urn:aigang:documentType:Feature%20Specification' in types
    assert 'urn:aigang:documentType:Build%20Brief' not in types


def test_a_rebuild_holds_what_the_running_store_holds(meta_core, tmp_path, settings):
    settings.MEMORY_SEMANTICS_STORE = str(tmp_path / 'store')
    a, b = meta_core.upload('Feature Specification'), meta_core.upload('Feature Specification')
    record(a, HEADER.format(title='A', identifier='SAME', version='7.0'))
    record(b, HEADER.format(title='B', identifier='SAME', version='7.0'))
    meta_core.supersede(b, a)
    call_command('run_semantics', '--once')
    before = sorted(map(str, _read(tmp_path / 'store')))
    reset_core_cache()                          # rebuild_semantics is a process of its own
    call_command('rebuild_semantics', stdout=type('W', (), {'write': lambda self, s: None})())
    assert sorted(map(str, _read(tmp_path / 'store'))) == before
