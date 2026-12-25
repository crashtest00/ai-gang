"""Projection Integrity REQ-01 to REQ-05: an index unit names the embedding
model that made its vector.

The release that adds the id changes no model, so a test makes the difference
itself. Where the running model must be able to run, the stored units are given
another id (``OTHER``) and the real model runs. Where the running id itself
must change, ``embedding.MODEL`` is replaced."""

import dataclasses
import logging
import sys
from pathlib import Path

import pytest
from django.core.management import call_command
from django.db import IntegrityError, connection

from extraction.models import ExtractionRecord
from index import embedding, store
from index.models import CLASS_LIBRARY, IndexFailure, IndexUnit
from index.status import index_status
from tests.index_support import (  # noqa: F401 - fixtures
    Background, archive_api, checkout, core, extraction, index_once, redis_client, search, seeded, stream, units,
    wait_until, work_item_event,
)
from tests.retrieval_support import ask, closed_core  # noqa: F401 - fixture
from tests.test_semantic_retrieval_support import (  # noqa: F401 - fixtures
    answered, corpus, deployment, layer, related_units,
)
from tests.test_semantics_declarations_support import _production_cache_is_fresh, meta_core  # noqa: F401 - fixtures

pytestmark = pytest.mark.django_db(transaction=True)

RUNNING = 'Alibaba-NLP/gte-modernbert-base@e7f32e3c00f91d699e8c43b53106206bcc72bb22'
OTHER = 'example/another-model@1111111111111111111111111111111111111111'
THIRD = 'example/third-model@2222222222222222222222222222222222222222'
WIDTH = embedding.MODEL.dim * 4


def _write(key, *texts):
    """A source's units, through the indexer's own write."""
    store.replace_units(key, CLASS_LIBRARY, {'eval': key}, [{
        'text': text,
        'reference': {'artifactId': '6c2c3f4e-0f2e-4b9a-9d41-2d6d6c3a7e10',
                      'stamp': {'updatedAt': '2026-10-01T00:00:00+00:00', 'sha256': 'e' * 64},
                      'lineStart': 1, 'lineEnd': 1, 'offset': 0, 'end': len(text)}} for text in texts])
    return units(source_key=key)


def _marked(directory: Path, real: str, marker: str) -> str:
    """The real model's files under a marker that names ``marker``."""
    directory.mkdir()
    for name in embedding.MODEL_FILES:
        (directory / name).symlink_to(Path(real) / name)
    (directory / embedding.MARKER).write_text(marker + '\n')
    return str(directory)


@pytest.fixture
def no_model(settings, tmp_path):
    """A switch: call it and the model's files are absent."""
    def absent():
        settings.MEMORY_EMBED_MODEL_DIR = str(tmp_path / 'no-model')
        embedding._loaded.clear()
        with pytest.raises(embedding.ModelUnavailable):
            embedding.model()
    yield absent
    embedding._loaded.clear()


@pytest.fixture
def embedded(monkeypatch):
    """Every text the model is asked to embed, one list for each call."""
    calls = []
    real = embedding.embed_units

    def spy(texts):
        calls.append(list(texts))
        return real(texts)
    monkeypatch.setattr(embedding, 'embed_units', spy)
    return calls


def _change_running_model(monkeypatch, settings, tmp_path):
    """Another model becomes the running one: the same files under a new id."""
    spec = dataclasses.replace(embedding.MODEL, name='example/next-model', revision='3' * 40)
    monkeypatch.setattr(embedding, 'MODEL', spec)
    settings.MEMORY_EMBED_MODEL_DIR = _marked(tmp_path / 'next-model', settings.MEMORY_EMBED_MODEL_DIR,
                                              embedding.pinned())
    return embedding.pinned()


def _rows(sql):
    with connection.cursor() as cur:
        cur.execute(sql)
        return [tuple(bytes(v) if isinstance(v, memoryview) else v for v in row) for row in cur.fetchall()]


# --- REQ-01: a unit names its embedding model ---------------------------------------

def test_req01_every_newly_indexed_unit_names_the_running_model(seeded):
    index_once()
    assert embedding.pinned() == RUNNING
    assert len({u.source_class for u in units()}) == 8
    assert {u.embedding_model for u in units()} == {RUNNING}


@pytest.mark.parametrize('value, constraint', [(None, 'embedding_model'), ('', 'index_unit_embedding_model_not_empty')])
def test_req01_the_database_refuses_a_unit_that_names_no_model(value, constraint):
    unit, = _write('artifact:a', 'The osprey nest is inspected every spring.')
    with pytest.raises(IntegrityError, match=constraint):
        with connection.cursor() as cur:
            cur.execute('UPDATE index_unit SET embedding_model = %s WHERE id = %s', [value, unit.id])


def test_req01_unchanged_text_keeps_its_old_id_and_does_not_call_the_model(
        monkeypatch, settings, tmp_path, embedded, no_model):
    texts = ['The osprey nest is inspected every spring.', 'Invoices are exported as CSV on Fridays.']
    before = _write('artifact:a', *texts)
    running = _change_running_model(monkeypatch, settings, tmp_path)
    embedded.clear()
    no_model()
    after = _write('artifact:a', *texts)
    assert embedded == []
    assert {u.id for u in after}.isdisjoint({u.id for u in before})      # written again, not left alone
    assert [(u.text, u.embedding_model, bytes(u.embedding)) for u in after] == [
        (u.text, RUNNING, bytes(u.embedding)) for u in before]
    assert running != RUNNING


def test_req01_a_source_that_grew_after_a_change_of_model_embeds_only_its_new_text(
        monkeypatch, settings, tmp_path, embedded):
    _write('artifact:a', 'The osprey nest is inspected every spring.')
    running = _change_running_model(monkeypatch, settings, tmp_path)
    embedded.clear()
    old, new = _write('artifact:a', 'The osprey nest is inspected every spring.', 'The nest was moved in May.')
    assert embedded == [['The nest was moved in May.']]
    assert (old.embedding_model, new.embedding_model) == (RUNNING, running)


@pytest.mark.parametrize('running_first', [True, False])
def test_req01_a_text_held_under_two_models_keeps_the_running_models_vector(embedded, running_first):
    text = 'The osprey nest is inspected every spring.'
    pair = _write('artifact:a', text, text)
    vector = bytes(pair[0].embedding)
    stale = pair[1] if running_first else pair[0]
    # The kept row is rewritten too, after the stale one, so that the heap's
    # order differs between the two cases.
    fresh = pair[0] if running_first else pair[1]
    IndexUnit.objects.filter(pk=stale.pk).update(embedding=bytes(WIDTH), embedding_model=OTHER)
    IndexUnit.objects.filter(pk=fresh.pk).update(embedding=vector)
    embedded.clear()
    after = _write('artifact:a', text, text)
    assert embedded == []
    assert [(bytes(u.embedding), u.embedding_model) for u in after] == [(vector, RUNNING)] * 2


# --- REQ-02: the upgrade treats every existing unit as current -----------------------

_UNIT_COLUMNS = ('id, source_class, scope, source_key, work_item_id::text, reference::text, text, position, current, '
                 'written_at, indexed_at, search::text, embedding')
_TABLES = ('index_source', 'index_cursor', 'index_failure', 'index_pending_artifact', 'index_specification_link',
           'index_state')


def _everything():
    found = {'index_unit': _rows(f'SELECT {_UNIT_COLUMNS} FROM index_unit ORDER BY id')}
    for table in _TABLES:
        found[table] = sorted(_rows(f'SELECT t::text FROM {table} t'))
    return found


@pytest.mark.parametrize('running_model_changed', [False, True])
def test_req02_the_upgrade_keeps_every_row_and_stamps_every_unit_without_the_model(
        seeded, monkeypatch, no_model, running_model_changed):
    index_once()
    store.record_failure('note:broken.md', 'session', 'unreadable', {'read': 'notes'})
    reasons = index_status()['reasons']
    before = _everything()
    assert len(before['index_unit']) >= 8
    assert all(before[t] for t in ('index_source', 'index_cursor', 'index_failure', 'index_specification_link',
                                   'index_state'))
    try:
        # Back to 0004, which keeps every unit too (the release's rollback).
        call_command('migrate', 'index', '0004', verbosity=0)
        assert not _rows("SELECT 1 FROM information_schema.columns WHERE table_name = 'index_unit' "
                         "AND column_name = 'embedding_model'")
        assert _everything() == before
        no_model()
        if running_model_changed:
            # The migration is read again under the new id, so an id taken
            # from the code instead of written out would show.
            monkeypatch.setattr(embedding, 'MODEL', dataclasses.replace(embedding.MODEL, name='example/next-model'))
            sys.modules.pop('index.migrations.0005_unit_model', None)
        call_command('migrate', 'index', verbosity=0)
        assert _everything() == before
        assert _rows('SELECT DISTINCT embedding_model FROM index_unit') == [(RUNNING,)]
        count = len(before['index_unit'])
        assert index_status()['reasons'] == reasons + (
            [f'{count} unit(s) embedded by {RUNNING}, not by the running model {embedding.pinned()}']
            if running_model_changed else [])
    finally:
        call_command('migrate', 'index', verbosity=0)


# --- REQ-03: a unit of another model is never a similarity hit ------------------------

QUESTION = 'Which bird makes its home beside our water tower?'
TEXT = 'Ospreys nest there: inspections happen every spring.'


@pytest.fixture
def planted(closed_core, redis_client):
    """A unit whose stored vector is the question's own, so none is closer,
    and whose text shares no word with the question."""
    unit, = _write('artifact:a', TEXT)
    _write('artifact:b', 'Invoices are exported as CSV on Fridays.')
    IndexUnit.objects.filter(pk=unit.pk).update(embedding=embedding.pack(embedding.embed_query(QUESTION)[None, :]))
    return unit.pk


def _answer(client, question):
    status, body = ask(client, question)
    assert status == 200, body
    return [p['unitId'] for p in body['passages']], body


def test_req03_a_unit_of_another_model_is_no_similarity_hit_but_full_text_finds_it(client, planted):
    IndexUnit.objects.filter(pk=planted).update(embedding_model=OTHER)
    assert planted not in _answer(client, QUESTION)[0]
    assert planted in _answer(client, 'When do inspections happen every spring?')[0]
    IndexUnit.objects.filter(pk=planted).update(embedding_model=RUNNING)
    assert _answer(client, QUESTION)[0][0] == planted


def test_req03_a_vector_of_another_width_is_never_unpacked(client, planted):
    """A later model can have another width. The table's check is lifted for
    the test, as that model's release will have to change it."""
    from retrieval import ranking
    name = 'index_unit_embedding_whole_vectors'
    check, = _rows(f"SELECT pg_get_constraintdef(oid) FROM pg_constraint WHERE conname = '{name}'")
    with connection.cursor() as cur:
        cur.execute(f'ALTER TABLE index_unit DROP CONSTRAINT {name}')
    try:
        IndexUnit.objects.filter(pk=planted).update(embedding=b'\x01' * 1022, embedding_model=OTHER)
        found, body = _answer(client, QUESTION)
        assert planted not in found and 'embedding model unavailable' not in body['incompleteReasons']
        # The read of the vectors applies the condition itself: a unit chosen
        # by an earlier query is refused there as well.
        key, = _rows(f'SELECT id, xmin::text FROM index_unit WHERE id = {planted}')
        assert ranking._VectorCache().matrix([key]) is None
    finally:
        IndexUnit.objects.all().delete()
        with connection.cursor() as cur:
            cur.execute(f'ALTER TABLE index_unit ADD CONSTRAINT {name} {check[0]}')


def test_req03_a_vector_rebuilt_in_place_is_read_again(client, planted):
    """The process that answers holds the old vector in its cache, and the
    unit keeps its id: its new row version makes the cache read again."""
    question = 'What do the ospreys do in spring, and who inspects them?'
    from retrieval import ranking
    IndexUnit.objects.filter(pk=planted).update(embedding=bytes(WIDTH))
    assert dict((u, s) for u, s, _ in ranking._similar(question, None, 10))[planted] == 0.0
    IndexUnit.objects.filter(pk=planted).update(embedding_model=OTHER)
    assert planted not in [u for u, _, _ in ranking._similar(question, None, 10)]
    assert store.reembed_units() == 1
    assert dict((u, s) for u, s, _ in ranking._similar(question, None, 10))[planted] > 0.5


def test_req03_a_semantic_relation_selects_a_unit_of_another_model(client, layer, corpus):
    question = 'Where do trailers wait?'
    before = related_units(answered(client, question, workItemId=corpus['W']))
    IndexUnit.objects.update(embedding_model=OTHER)
    after = related_units(answered(client, question, workItemId=corpus['W']))
    assert before and set(after) == set(before)


# --- REQ-04: index status reports units of another model -----------------------------

def _reason(count, model):
    return f'{count} unit(s) embedded by {model}, not by the running model {RUNNING}'


def test_req04_status_and_retrieve_name_the_units_of_each_other_model_until_they_are_rebuilt(seeded, client):
    index_once()
    assert index_status()['reasons'] == []
    ids = [u.id for u in units()]
    IndexUnit.objects.filter(pk__in=ids[:3]).update(embedding_model=OTHER)
    status = index_status()
    assert status['incomplete'] is True and status['reasons'] == [_reason(3, OTHER)]
    _, body = ask(client, 'What was the culprit?')
    assert body['incomplete'] is True and _reason(3, OTHER) in body['incompleteReasons']

    IndexUnit.objects.filter(pk=ids[3]).update(embedding_model=THIRD)
    assert index_status()['reasons'] == [_reason(3, OTHER), _reason(1, THIRD)]

    index_once()                                                # four units: one pass rebuilds them all
    status = index_status()
    assert status['incomplete'] is False and status['reasons'] == []
    assert not any('embedded by' in r for r in ask(client, 'What was the culprit?')[1]['incompleteReasons'])


# --- REQ-05: the indexer rebuilds units of another model in place -----------------------

def _text(n):
    return f'Shelf codeword{n} holds the calibration weights.'


@pytest.fixture
def forty(core, redis_client, archive_api, checkout):
    """Forty units under another model's id, with vectors that say nothing,
    in an index that is otherwise current."""
    for n in range(40):
        extraction(text=_text(n))
    index_once()
    found = units(source_class=CLASS_LIBRARY)
    assert len(found) == 40 and index_status()['reasons'] == []
    IndexUnit.objects.filter(source_class=CLASS_LIBRARY).update(embedding=bytes(WIDTH), embedding_model=OTHER)


def _left():
    return IndexUnit.objects.filter(embedding_model=OTHER).count()


def _all_forty_findable():
    assert IndexUnit.objects.filter(source_class=CLASS_LIBRARY).count() == 40
    for n in range(40):
        assert [u.text for u in search(f'codeword{n}')] == [_text(n)]


def _rebuilt_rows():
    return dict(_rows(f"SELECT id, xmin::text FROM index_unit WHERE embedding_model = '{RUNNING}' "
                      f"AND source_class = '{CLASS_LIBRARY}'"))


def test_req05_a_pass_takes_sixteen_writes_vector_and_id_together_and_a_new_start_carries_on(
        forty, embedded, monkeypatch):
    # What the model made of each text. The 8-bit model's vector of a text
    # varies a little with the texts beside it, so the call itself is the
    # reference, not a second embedding.
    made, spied = {}, embedding.embed_units

    def keep(texts):
        vectors = spied(texts)
        made.update(zip(texts, vectors, strict=True))
        return vectors
    monkeypatch.setattr(embedding, 'embed_units', keep)
    ids = {u.id for u in units(source_class=CLASS_LIBRARY)}
    embedded.clear()
    updates = []

    def record(execute, sql, params, many, context):
        if sql.startswith('UPDATE "index_unit"'):
            updates.append(sql)
        return execute(sql, params, many, context)
    with connection.execute_wrapper(record):
        index_once()                                            # one pass, then the process stops
    assert [len(call) for call in embedded] == [16] and _left() == 24
    assert len(updates) == 16 and all('"embedding" =' in u and '"embedding_model" =' in u for u in updates)
    _all_forty_findable()
    first = _rebuilt_rows()

    index_once()
    assert _left() == 8
    _all_forty_findable()
    index_once()
    index_once()
    assert [len(call) for call in embedded] == [16, 16, 8] and _left() == 0
    texts = [text for call in embedded for text in call]
    assert len(set(texts)) == 40                                # none was embedded twice
    done = _rebuilt_rows()
    assert set(done) == ids and first.items() <= done.items()   # the same rows, the first ones not touched again
    for unit in units(source_class=CLASS_LIBRARY):
        assert bytes(unit.embedding) == made[unit.text]
    _all_forty_findable()
    assert not IndexFailure.objects.exists() and index_status()['reasons'] == []


def test_req05_an_event_that_arrives_during_a_pass_is_handled_before_the_next(
        forty, core, redis_client, monkeypatch):
    real = embedding.embed_units
    passes, seen = [], []

    def spy(texts):
        if all('codeword' in text for text in texts):
            passes.append((len(texts), _left(), bool(search('narwhal'))))
            seen.append(_rows("SELECT count(*) FROM pg_locks WHERE locktype = 'advisory' AND granted "
                              'AND pid = pg_backend_pid()')[0][0])
            _all_forty_findable()
            if len(passes) == 1:
                item = core.work_item('Calibrate the narwhal sensor')
                redis_client.xadd(stream(), work_item_event('work_item.created', item['id']))
        return real(texts)
    monkeypatch.setattr(embedding, 'embed_units', spy)
    redis_client.xadd(stream(), work_item_event('work_item.updated'))      # the stream exists from the start
    with Background(20):
        wait_until(lambda: _left() == 0, timeout=20)
    assert passes == [(16, 40, False), (16, 24, True), (8, 8, True)]
    assert seen == [1, 1, 1]                                    # under the index's own lock
    assert not IndexFailure.objects.exists()


def test_req05_while_the_model_cannot_run_every_unit_stays_and_the_next_pass_tries_again(
        forty, settings, no_model, caplog):
    directory = settings.MEMORY_EMBED_MODEL_DIR
    before = _everything()['index_unit']
    no_model()
    with caplog.at_level(logging.WARNING, logger='memory.index'):
        call_command('run_indexer', max_seconds=3)
    tries = [r for r in caplog.records if 'tried again on the next pass' in r.getMessage()]
    assert len(tries) >= 2                                      # not once and then never
    assert _everything()['index_unit'] == before and _left() == 40
    _all_forty_findable()
    assert not IndexFailure.objects.exists()
    assert index_status()['reasons'] == [_reason(40, OTHER)]

    settings.MEMORY_EMBED_MODEL_DIR = directory
    index_once()
    assert _left() == 24


def test_req05_a_running_indexer_goes_on_after_a_failed_pass(forty, monkeypatch):
    real = embedding.embed_units
    calls = []

    def flaky(texts):
        calls.append(len(texts))
        if len(calls) <= 2:
            raise embedding.ModelUnavailable('out of memory')
        return real(texts)
    monkeypatch.setattr(embedding, 'embed_units', flaky)
    with Background(12):
        wait_until(lambda: _left() == 0, timeout=12)
    assert calls == [16, 16, 16, 16, 8]
    assert not IndexFailure.objects.exists() and ExtractionRecord.objects.count() == 40
