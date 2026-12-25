"""Evidence De-duplication REQ-01 … REQ-07 (Know PRD AC-02): copies of one
statement are returned as one passage that lists every source, the freed
places go to the next distinct passages, and near-copies that say opposite
things are never collapsed (tests/fixtures/near_duplicates.json).

The rule's own module is imported inside the tests that call it, so that the
tests through the route also run on code that does not have it."""

import json
import uuid
from pathlib import Path

import pytest

from index import render, store
from index.models import IndexUnit
from retrieval.models import QueryLog
from tests.index_support import core, redis_client  # noqa: F401 - fixtures
from tests.retrieval_support import ask, closed_core, status_core  # noqa: F401 - fixtures

FIXTURE = Path(__file__).parent / 'fixtures' / 'near_duplicates.json'
PAIRS = json.loads(FIXTURE.read_text())
LIBRARY, SPEC, SESSION, COMMENT = 'library_file', 'specification', 'session', 'work_item_comment'
STAMP = '2026-10-01T00:00:00+00:00'

through_the_route = pytest.mark.django_db(transaction=True)


# --- Passages as the index holds them -----------------------------------------------------

def library(text, artifact_id=None, source_class=LIBRARY):
    return {'class': source_class, 'text': text, 'reference': {
        'artifactId': artifact_id or str(uuid.uuid4()), 'stamp': {'updatedAt': STAMP, 'sha256': 'e' * 64},
        'offset': 0, 'end': len(text), 'lineStart': 1, 'lineEnd': 1}}


def session(text):
    ident = str(uuid.uuid4())
    return {'class': SESSION, 'text': text, 'reference': {
        'sessionId': ident, 'file': f'sessions/{ident}.jsonl', 'turn': 1, 'lines': [1], 'lineStart': 1, 'lineEnd': 1,
        'offset': 0, 'end': len(text)}}


def comment(body, author='backend-agent', file=None):
    """A comment, rendered by the indexer's own code."""
    ident, item = str(uuid.uuid4()), str(uuid.uuid4())
    rendered = render.comment({'id': ident, 'author': author, 'body': body, 'reference_file': file})
    return {'class': COMMENT, 'text': rendered.text, 'reference': {
        'workItemId': item, 'commentId': ident, 'offset': 0, 'end': len(rendered.text),
        'fields': [{'path': list(path), 'span': [start, end], 'valueOffset': 0}
                   for start, end, path in rendered.spans]}}


def member(labelled):
    """One member of a fixture pair, as a passage."""
    if labelled['class'] == COMMENT:
        return comment(labelled['text'], labelled.get('author', 'backend-agent'))
    if labelled['class'] == SESSION:
        return session(labelled['text'])
    return library(labelled['text'], source_class=labelled['class'])


def index(passage) -> int:
    """Index the passage as a source of its own; its unit id."""
    key = f'test:{uuid.uuid4()}'
    store.replace_units(key, passage['class'], {'test': key},
                        [{'reference': passage['reference'], 'text': passage['text']}])
    return IndexUnit.objects.get(source_key=key).id


def words(passage):
    from retrieval import duplicates
    return duplicates.comparison_words(passage['class'], passage['text'], passage['reference'])


# --- REQ-03: the threshold, measured against the labelled pairs ----------------------------

def measured(label):
    """``(distance, edit)`` of every pair of a set, by the production code."""
    from retrieval import duplicates
    return [(duplicates.distance(words(member(pair['a'])), words(member(pair['b']))), pair['edit'])
            for pair in PAIRS[label]]


def check_the_threshold():
    from retrieval import duplicates
    same, opposite = measured('same_meaning'), measured('opposite_meaning')
    largest, smallest = max(d for d, _ in same), min(d for d, _ in opposite)
    report = (f'threshold {duplicates.MAX_CHANGED_WORDS}; largest same-meaning distance {largest}: '
              f'{[edit for d, edit in same if d == largest]}; smallest opposite-meaning distance {smallest}: '
              f'{[edit for d, edit in opposite if d == smallest]}')
    print(report)
    assert largest <= duplicates.MAX_CHANGED_WORDS < smallest, report
    return largest, smallest


def test_req03_the_threshold_separates_the_labelled_pairs():
    assert check_the_threshold() == (0, 1)


def test_req03_a_threshold_of_one_word_fails_and_names_the_pairs(monkeypatch):
    from retrieval import duplicates
    monkeypatch.setattr(duplicates, 'MAX_CHANGED_WORDS', 1)
    with pytest.raises(AssertionError) as failure:
        check_the_threshold()
    said = str(failure.value)
    assert 'largest same-meaning distance 0' in said and 'smallest opposite-meaning distance 1' in said
    assert 'a negation at the start' in said and 'one changed comma' in said


def test_req03_the_fixture_covers_the_edits_the_specification_names():
    same, opposite = ({pair['edit'] for pair in PAIRS[label]} for label in ('same_meaning', 'opposite_meaning'))
    assert same >= {'re-wrapped lines', 'added emphasis', 'an added list marker', 'an added heading marker',
                    'changed case', 'curly quotation marks', 'a dropped final full stop', 'a changed speaker label',
                    'a changed author label'}
    assert opposite >= {'a negation at the start', 'a negation in the middle', 'a negation at the end', 'an antonym',
                        'before and after', 'MUST and MAY', 'two names exchanged', 'a changed number',
                        'a changed sign', 'a changed comparison operator', 'one changed comma',
                        'one word in a long passage'}
    long, = [pair for pair in PAIRS['opposite_meaning'] if pair['edit'] == 'one word in a long passage']
    assert min(len(long['a']['text']), len(long['b']['text'])) > 1500
    changed = [(a, b) for a, b in zip(long['a']['text'].split(), long['b']['text'].split(), strict=True) if a != b]
    assert len(changed) == 1


@through_the_route
def test_req03_both_members_of_every_opposite_pair_are_returned_apart(client, redis_client, closed_core):
    indexed = [(pair, index(member(pair['a'])), index(member(pair['b']))) for pair in PAIRS['opposite_meaning']]
    for pair, a, b in indexed:
        status, body = ask(client, pair['a']['text'], limit=50)
        assert status == 200, body
        assert {a, b} <= {p['unitId'] for p in body['passages']}, pair['edit']
        assert all('sources' not in p for p in body['passages']), pair['edit']
