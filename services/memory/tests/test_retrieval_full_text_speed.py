"""BF-045: full-text retrieval reads each question word through the text
index (``retrieval.ranking._lexical``, ``_document_frequencies``), with
sequential scans and JIT off for those reads only.

1. ``_lexical`` returns what a reference that counts and matches each word
   separately returns: the same units in the same order, with the same
   ``terms``, and scores and coverage equal within 1e-9, for a question
   with common, rare and absent words, with and without a scope.
2. The two settings are off during the reads and back at their earlier
   values afterwards: inside an open transaction, outside one, and when a
   read fails.

The units are written directly (a zero embedding): only full-text search runs.
"""

import pytest
from django.db import connection, transaction
from django.utils import timezone

from index.models import (CLASS_PLATFORM, CLASS_SESSION, CLASS_SPECIFICATION, EMBEDDING_BYTES, IndexUnit,
                          SCOPE_PLATFORM, SCOPE_PROJECT)
from retrieval import ranking

pytestmark = pytest.mark.django_db(transaction=True)

# Lexemes: gateway (common), retri, deliveri, key (medium), idempot (rare),
# zebra (in no current unit).
QUESTION = 'Does the gateway retry each delivery with an idempotency key, like a zebra?'
UNITS = 480
# The database refuses a unit without whole vectors; no embedding is read here.
EMBEDDING = bytes(EMBEDDING_BYTES)
MODEL = 'example/model@1'
# The keys the database asks of these three classes' references.
REFERENCE = dict.fromkeys(('sessionId', 'file', 'turn', 'lines', 'artifactId', 'commit', 'path', 'lineStart', 'lineEnd',
                           'offset', 'end'), 0) | {'stamp': {'updatedAt': '', 'sha256': ''}}


def _text(n: int) -> str:
    words = [f'unit{n}']
    if n % 11:
        words.append('gateway')
    if n % 3 == 0:
        words.append('retry')
    if n % 5 == 0:
        words.append('delivery')
    if n % 7 == 0:
        words.append('key')
    if n in (4, 150, 301):
        words.append('idempotency')
    return ' '.join(words) + '.'


@pytest.fixture
def corpus():
    """480 current units over three classes and both scopes, so the
    per-class window of ``CANDIDATES`` cuts the authored partition, and
    some units that are not current and hold every word, the absent one too."""
    now = timezone.now()
    classes = [(CLASS_SESSION, SCOPE_PROJECT), (CLASS_SPECIFICATION, SCOPE_PROJECT), (CLASS_PLATFORM, SCOPE_PLATFORM)]
    rows = []
    for n in range(UNITS):
        source_class, scope = classes[n % 3]
        rows.append(IndexUnit(source_class=source_class, scope=scope, source_key=f'bf045:{n}',
                              reference=REFERENCE | {'n': n}, text=_text(n), indexed_at=now, embedding=EMBEDDING,
                              embedding_model=MODEL))
    for n in range(6):
        source_class, scope = classes[n % 3]
        rows.append(IndexUnit(source_class=source_class, scope=scope, source_key=f'bf045:old:{n}',
                              reference=REFERENCE | {'n': n}, text='gateway retry delivery key idempotency zebra.',
                              indexed_at=now, embedding=EMBEDDING, embedding_model=MODEL, current=False))
    IndexUnit.objects.bulk_create(rows)


def _reference(question, scope, params):
    """``_lexical``'s result computed word by word: one ``count(*)`` per
    word for its document frequency, and the units holding each word read
    separately, summed in Python in the question's word order."""
    terms = ranking.question_terms(question)
    scope_sql, scope_args = ('AND scope = %s', [scope]) if scope is not None else ('', [])
    with connection.cursor() as cur:
        cur.execute('SELECT count(*) FROM index_unit WHERE current')
        total = cur.fetchone()[0]
        dfs, holders = {}, {}
        for term in terms:
            cur.execute("SELECT count(*) FROM index_unit WHERE current AND search @@ to_tsquery('simple', %s)",
                        [ranking._quote(term)])
            dfs[term] = cur.fetchone()[0]
            cur.execute("SELECT id FROM index_unit WHERE current AND search @@ to_tsquery('simple', %s) "
                        + scope_sql, [ranking._quote(term)] + scope_args)
            holders[term] = {row[0] for row in cur.fetchall()}
        cur.execute('SELECT id, source_class FROM index_unit')
        classes = dict(cur.fetchall())
    weights = {t: ranking.idf(total, df) for t, df in dfs.items()}
    present = [t for t in terms if dfs[t] > 0]
    possible = sum(w for t, w in weights.items() if dfs[t] > 0) + params.unseen_weight * sum(
        w for t, w in weights.items() if dfs[t] == 0)
    matched, counts = {}, {}
    for term in present:
        for unit_id in holders[term]:
            matched[unit_id] = matched.get(unit_id, 0.0) + weights[term]
            counts[unit_id] = counts.get(unit_id, 0) + 1
    ordered = sorted(matched, key=lambda unit_id: (-matched[unit_id], unit_id))
    sessions = [u for u in ordered if classes[u] == CLASS_SESSION][:ranking.CANDIDATES]
    others = [u for u in ordered if classes[u] != CLASS_SESSION][:ranking.CANDIDATES]
    window = sorted(sessions + others, key=lambda unit_id: (-matched[unit_id], unit_id))
    return [(u, matched[u], counts[u], matched[u] / possible) for u in window], len(present), dfs


@pytest.mark.parametrize('scope', [None, SCOPE_PROJECT, SCOPE_PLATFORM])
def test_lexical_matches_a_word_by_word_reference(corpus, scope):
    params = ranking.Params()
    expected, expected_present, dfs = _reference(QUESTION, scope, params)
    # The question holds a common, a rare and an absent word.
    assert dfs['gateway'] > UNITS // 2 and 0 < dfs['idempot'] <= 3 and dfs['zebra'] == 0
    if scope is None:
        # About 290 authored units match: the window cuts that partition.
        authored = [u for u, _, _, _ in expected if IndexUnit.objects.get(id=u).source_class != CLASS_SESSION]
        assert len(authored) == ranking.CANDIDATES

    found, present = ranking._lexical(QUESTION, scope, params)

    assert present == expected_present
    assert [c.unit_id for c in found] == [unit_id for unit_id, _, _, _ in expected]
    assert [c.terms for c in found] == [terms for _, _, terms, _ in expected]
    for candidate, (_, score, _, coverage) in zip(found, expected):
        assert candidate.score == pytest.approx(score, abs=1e-9)
        assert candidate.coverage == pytest.approx(coverage, abs=1e-9)
    if scope is not None:
        assert {c.scope for c in found} == {scope}


def _settings():
    with connection.cursor() as cur:
        cur.execute("SELECT current_setting('enable_seqscan'), current_setting('jit')")
        return cur.fetchone()


def _spy(monkeypatch, fail=False):
    """Record the settings ``_document_frequencies`` runs under; with
    ``fail``, make it raise after recording them."""
    seen = []
    real = ranking._document_frequencies

    def recorded(terms):
        seen.append(_settings())
        if fail:
            raise RuntimeError('read failed')
        return real(terms)
    monkeypatch.setattr(ranking, '_document_frequencies', recorded)
    return seen


def test_settings_return_to_their_earlier_values_inside_an_open_transaction(corpus, monkeypatch):
    seen = _spy(monkeypatch)
    with transaction.atomic():
        with connection.cursor() as cur:
            cur.execute('SET LOCAL enable_seqscan = on')
            cur.execute('SET LOCAL jit = on')
        found, _ = ranking._lexical(QUESTION, None, ranking.Params())
        assert found
        assert seen == [('off', 'off')]
        assert _settings() == ('on', 'on')


def test_settings_return_to_their_earlier_values_outside_a_transaction(corpus, monkeypatch):
    seen = _spy(monkeypatch)
    with connection.cursor() as cur:
        cur.execute('SET enable_seqscan = on')
        cur.execute('SET jit = on')
    ranking._lexical(QUESTION, None, ranking.Params())
    assert seen == [('off', 'off')]
    assert _settings() == ('on', 'on')


def test_settings_return_to_their_earlier_values_when_a_read_fails(corpus, monkeypatch):
    seen = _spy(monkeypatch, fail=True)
    with transaction.atomic():
        with connection.cursor() as cur:
            cur.execute('SET LOCAL enable_seqscan = on')
            cur.execute('SET LOCAL jit = on')
        with pytest.raises(RuntimeError):
            ranking._lexical(QUESTION, None, ranking.Params())
        assert seen == [('off', 'off')]
        # The open transaction is still usable, with its own settings.
        assert _settings() == ('on', 'on')
