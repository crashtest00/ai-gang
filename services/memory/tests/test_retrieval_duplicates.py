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
                        'operators that look like emphasis', 'one word in a long passage'}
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


# --- REQ-01: what is compared ------------------------------------------------------------------

EQUAL = [
    ('1 a speaker label', session('User: Retry the job'), session('Reasoning: Retry the job')),
    ('1 an author label', comment('Retry the job', 'backend-agent'), comment('Retry the job', 'qa-agent')),
    ('2 normalisation form C', library('Restart the café kiosk'), library('Restart the café kiosk')),
    ('2 curly quotation marks', library('The “beta” flag isn’t set'), library('The "beta" flag isn\'t set')),
    ('3 a heading marker', library('### Retry the job'), library('Retry the job')),
    ('3 a list marker', library('* Retry the job'), library('Retry the job')),
    ('3 a marker after a blank line', library('Steps\n\n+ Retry the job'), library('Steps\n\nRetry the job')),
    ('4 bold text', library('You **MUST NOT** retry'), library('You MUST NOT retry')),
    ('4 backquotes', library('Set `retry_limit` first'), library('Set retry_limit first')),
    ('4 a pair in punctuation', library('(**Never**, `ever`)'), library('(Never, ever)')),
    ('5 the last full stop', library('Retry the job.\n'), library('Retry the job\n')),
    ('6 white space', library('Retry\nthe   job'), library('Retry the job')),
    ('7 case', library('RETRY, the Job!'), library('retry, the job!')),
]
DIFFERENT = [
    ('a comma', library('No, retry the job'), library('No retry the job')),
    ('a sign', library('-5'), library('5')),
    ('a sign after a space', library('-  5 degrees'), library('5 degrees')),
    ('an operator', library('x > 5'), library('x < 5')),
    ('the case of an option', library('-v'), library('-V')),
    ('a superscript', library('10²'), library('102')),
    ('the file a comment names', comment('Fixed', file='a.py'), comment('Fixed', file='b.py')),
    ('an author label a comment only quotes', comment('Comment by: qa-agent\nFixed'), comment('Fixed')),
    ('a speaker label in a document', library('User: Retry the job'), library('Retry the job')),
    ('a list marker inside a list', library('Total: 9\n- x'), library('Total: 9\nx')),
    ('emphasis marks that are operators', library('2 ** 3'), library('2 3')),
    ('operators around a sum', library('2**3 + 4**5'), library('23 + 45')),
    ('a pair a letter touches before it', library('x**2**'), library('x2')),
    ('a pair a digit touches after it', library('`a`1'), library('a1')),
    ('a marked option', library('Pass `-f` to it'), library('Pass f to it')),
    ('the case of a name with a symbol', library('Port it to C#'), library('Port it to c#')),
    ('two letters that only look alike folded', library('in Maßen'), library('in Massen')),
    ('an ellipsis', library('Retry...'), library('Retry')),
]


@pytest.mark.parametrize('a, b', [row[1:] for row in EQUAL], ids=[row[0] for row in EQUAL])
def test_req01_a_difference_of_form_is_not_compared(a, b):
    assert words(a) == words(b) != ()


@pytest.mark.parametrize('a, b', [row[1:] for row in DIFFERENT], ids=[row[0] for row in DIFFERENT])
def test_req01_every_other_difference_counts(a, b):
    assert words(a) != words(b)


# --- REQ-02: the rule and its threshold ----------------------------------------------------------

def test_req02_the_distance_is_the_fewest_words_inserted_deleted_or_replaced():
    from retrieval.duplicates import distance
    for a, b, expected in [('a b c', 'a b c', 0), ('a b c', 'a x c', 1), ('a b c', 'a c', 1), ('a b', 'x a b y', 2),
                           ('a b c d', 'b c d e', 2), ('', 'a b', 2), ('a b', 'b a', 2)]:
        a, b = tuple(a.split()), tuple(b.split())
        assert distance(a, b) == distance(b, a) == expected
        for at_most in range(4):
            assert (distance(a, b, at_most) <= at_most) is (expected <= at_most)


def test_req02_passages_collapse_at_distance_0_and_not_at_1():
    from retrieval.duplicates import near_duplicates
    assert near_duplicates(words(library('Retry the job')), words(library('retry the job.')))
    assert not near_duplicates(words(library('Retry the job')), words(library('Never retry the job')))


def test_req02_a_passage_with_no_words_is_a_copy_of_nothing():
    from retrieval.duplicates import near_duplicates
    assert words(library(' . ')) == ()
    assert not near_duplicates((), ())


@pytest.mark.parametrize('field', ['nearDuplicateMaxChangedWords', 'maxChangedWords', 'threshold'])
@through_the_route
def test_req02_no_request_field_names_the_threshold(client, field):
    status, body = ask(client, 'x', **{field: 1})
    assert status == 400 and field in json.dumps(body)


@through_the_route
def test_req02_copies_collapse_by_the_same_rule_with_the_embedding_model_unavailable(client, redis_client,
                                                                                      closed_core, monkeypatch):
    from index import embedding
    a, b, c = (index(library(text)) for text in ('The quokka gateway retries three times.',
                                                 'the quokka gateway\n**retries** three times',
                                                 'The quokka gateway never retries three times.'))

    def unavailable(*args, **kwargs):
        raise embedding.ModelUnavailable('no model')
    monkeypatch.setattr(embedding, 'embed_query', unavailable)
    body = answered(client, 'quokka gateway retries')
    assert any('model unavailable' in reason for reason in body['incompleteReasons'])
    assert sorted(map(sorted, members(body))) == sorted([sorted([a, b]), [c]])


# --- REQ-04 … REQ-07, through the route -------------------------------------------------------------

STATEMENT = 'The quokka gateway retries a failed delivery three times.'
QUESTION = 'How many times does the quokka gateway retry a failed delivery?'
# Six copies of one statement, some word for word and some with a small edit.
COPIES = [f'User: {STATEMENT}\n', f'Assistant: {STATEMENT}\n', f'Assistant: {STATEMENT}\n',
          'User: the quokka gateway\nretries a failed delivery three times\n',
          'Reasoning: The quokka gateway **retries** a failed delivery three times.\n']
DISTINCT = ['A failed delivery is retried by the quokka gateway after a pause of two seconds.',
            'The quokka gateway writes each failed delivery to a table that operators read.',
            'Operators can ask the quokka gateway to retry one failed delivery by hand.']


def answered(client, question, **fields):
    status, body = ask(client, question, **fields)
    assert status == 200, body
    return body


def members(body):
    """The unit ids each returned passage stands for."""
    return [[s['unitId'] for s in p.get('sources', [p])] for p in body['passages']]


@pytest.fixture
def ranked(monkeypatch):
    """Puts the units in a set order, with the scores of that order: what is
    tested is how the answer is assembled from ranked candidates. The ranking
    itself still runs, and finds every one of them."""
    from dataclasses import replace

    from retrieval import ranking
    real = ranking.fuse

    def put(order):
        def fuse(*args, **kwargs):
            found = {c.unit_id: c for c in real(*args, **kwargs)}
            assert set(order) <= set(found)
            return [replace(found[unit], score=1 / n) for n, unit in enumerate(order, 1)]
        monkeypatch.setattr(ranking, 'fuse', fuse)
    return put


def current_in_core(status_core, *passages):
    for passage in passages:
        status_core.artifacts[passage['reference']['artifactId']] = STAMP


@through_the_route
def test_req04_req05_copies_become_one_passage_and_the_distinct_ones_keep_their_order(client, redis_client,
                                                                                       closed_core, ranked):
    copies = [index(session(text)) for text in COPIES] + [index(comment(STATEMENT))]
    x, y, z = (index(library(text)) for text in DISTINCT)
    ranked([x, copies[2], copies[0], y, copies[5], copies[1], z, copies[3], copies[4]])
    body = answered(client, QUESTION)
    assert members(body) == [[x], [copies[n] for n in (2, 0, 5, 1, 3, 4)], [y], [z]]
    assert [p['rank'] for p in body['passages']] == [1, 2, 3, 4]
    # Each passage has the score of its own place; joining it changes none.
    assert [p['score'] for p in body['passages']] == [1.0, 0.5, 0.25, round(1 / 7, 4)]
    assert body['passages'][1]['text'] == COPIES[2]


@through_the_route
def test_req04_the_returned_passage_keeps_the_score_the_ranking_gave_it(client, redis_client, closed_core):
    from retrieval import ranking
    for text in COPIES:
        index(session(text))
    for text in DISTINCT:
        index(library(text))
    found = ranking.rankings(QUESTION, limit=20)
    scores = {c.unit_id: round(c.score, 4) for c in ranking.fuse(found)}
    body = answered(client, QUESTION)
    assert sorted(map(len, members(body))) == [1, 1, 1, 5]
    for passage in body['passages']:
        assert passage['score'] == scores[passage['unitId']]
        assert all(scores[s['unitId']] <= passage['score'] for s in passage.get('sources', []))


@through_the_route
def test_req04_a_superseded_copy_is_withheld_and_is_nobodys_source(client, redis_client, status_core, ranked):
    old, new, other = library(STATEMENT), library(DISTINCT[0]), library(STATEMENT)
    current_in_core(status_core, old, new, other)
    status_core.supersede(old['reference']['artifactId'], new['reference']['artifactId'])
    first, copy, last = index(old), index(other), index(session(COPIES[0]))
    ranked([first, copy, last])
    body = answered(client, QUESTION)
    assert members(body) == [[copy, last]]
    assert [w['unitId'] for w in body['withheld']] == [first]
    assert old['reference']['artifactId'] not in json.dumps(body['passages'])


@through_the_route
def test_req04_a_superseded_copy_below_a_full_answer_is_withheld_and_not_listed(client, redis_client, status_core,
                                                                                 ranked):
    old, new, other = library(STATEMENT), library(DISTINCT[0]), library(STATEMENT)
    current_in_core(status_core, old, new, other)
    status_core.supersede(old['reference']['artifactId'], new['reference']['artifactId'])
    copy, first = index(other), index(old)
    ranked([copy, first])
    body = answered(client, QUESTION, limit=1)
    assert members(body) == [[copy]] and 'sources' not in body['passages'][0]
    assert [w['unitId'] for w in body['withheld']] == [first]


@through_the_route
def test_req05_a_collapsed_passage_lists_every_source_and_each_resolves(client, redis_client, status_core, core):
    item = core.work_item('Gateway', 'Retries.')
    record = core.comment(item['id'], STATEMENT)
    rendered = render.comment(record)
    note = comment(STATEMENT)
    note['reference'].update(workItemId=item['id'], commentId=record['id'], end=len(rendered.text), fields=[
        {'path': list(path), 'span': [start, end], 'valueOffset': 0} for start, end, path in rendered.spans])
    note['text'] = rendered.text
    origins = {index(p): p for p in [*map(session, COPIES), note]}
    apart = {index(p) for p in map(session, ('User: The quokka gateway logs each retry of a failed delivery.\n',
                                             'User: The quokka gateway never retries a failed delivery.\n'))}
    body = answered(client, QUESTION)
    collapsed, = [p for p in body['passages'] if 'sources' in p]
    assert {p['unitId'] for p in body['passages']} == apart | {collapsed['unitId']}
    entries = collapsed['sources']
    assert len(entries) == 6 and {e['unitId'] for e in entries} == set(origins)
    first = entries[0]
    assert first == {key: collapsed[key] for key in first}
    for entry in entries:
        assert set(entry) == {'unitId', 'class', 'scope', 'reference', 'source', 'writtenAt', 'sourceStatus'}
        origin = origins[entry['unitId']]
        assert (entry['class'], entry['reference']) == (origin['class'], origin['reference'])
        if entry['class'] == COMMENT:
            assert entry['sourceStatus']['state'] == 'known'
            assert (entry['source']['read'], entry['source']['record']) == (
                f"/work-items/{item['id']}?full=true", record['id'])
        else:
            assert origin['reference']['sessionId'] in entry['source']['read']
    for passage in body['passages']:
        if passage is not collapsed:
            assert set(passage) == set(collapsed) - {'sources'}


@through_the_route
def test_req05_an_unavailable_source_of_a_collapsed_passage_is_reported(client, redis_client, status_core, ranked):
    document = library(STATEMENT)
    status_core.artifact_errors[document['reference']['artifactId']] = 500
    said, copy = index(session(COPIES[0])), index(document)
    ranked([said, copy])
    body = answered(client, QUESTION)
    assert members(body) == [[said, copy]] and body['passages'][0]['sourceStatus'] is None
    assert body['statusUnavailable'] is True


@through_the_route
def test_req06_the_freed_places_go_to_the_next_distinct_passages(client, redis_client, status_core, ranked):
    distinct = [library(text) for text in DISTINCT[:2]]
    current_in_core(status_core, *distinct)
    copies = [index(session(text)) for text in COPIES] + [index(session(COPIES[0]))]
    x, y = map(index, distinct)
    ranked([*copies, x, y])
    # limit 3: the second distinct passage lies beyond the first limit * 2 candidates.
    assert members(answered(client, QUESTION, limit=3)) == [copies, [x], [y]]
    status_core.access_log.clear()
    body = answered(client, QUESTION, limit=1)
    assert members(body) == [copies] and body['withheld'] == []
    assert status_core.access_log == []


@through_the_route
def test_req06_the_session_cap_counts_the_session_passages_placed(client, redis_client, status_core, ranked):
    document = library(DISTINCT[0])
    current_in_core(status_core, document)
    copies = [index(session(text)) for text in COPIES]
    other, x = index(session(f'User: {DISTINCT[1]}\n')), index(document)
    ranked([copies[0], other, *copies[1:], x])
    assert members(answered(client, QUESTION, sessionCap=1)) == [copies, [x]]
    assert members(answered(client, QUESTION, sessionCap=2)) == [copies, [other], [x]]
    assert members(answered(client, QUESTION, sessionCap=0)) == [[x]]


@through_the_route
def test_req06_a_withheld_session_passage_does_not_count_against_the_cap(client, redis_client, closed_core, ranked,
                                                                         monkeypatch):
    from retrieval import ranking
    broken, said = index(session(COPIES[0])), index(session(f'User: {DISTINCT[1]}\n'))
    ranked([broken, said])
    ordered = ranking.fuse

    def without_a_reference(*args, **kwargs):
        found = ordered(*args, **kwargs)
        found[0].reference = {}
        return found
    monkeypatch.setattr(ranking, 'fuse', without_a_reference)
    body = answered(client, QUESTION, sessionCap=1)
    assert members(body) == [[said]] and [w['unitId'] for w in body['withheld']] == [broken]


@pytest.fixture
def seeded_from(monkeypatch, settings):
    """The units the relation ranking is seeded from, by the real choice;
    the step that would query the semantic layer is not reached."""
    from retrieval import selection
    settings.MEMORY_SEMANTIC_SELECTION = 'on'
    chosen = []

    def select(found, *, work_item_id=None):
        chosen.append([s.unit for s in found if s.origin == 'ranking'])
        return selection.Selection()
    monkeypatch.setattr(selection, 'select', select)
    return chosen


@through_the_route
def test_req06_the_seed_is_the_one_chosen_from_the_capped_list(client, redis_client, status_core, ranked,
                                                               seeded_from):
    document, platform = library(DISTINCT[0]), []
    current_in_core(status_core, document)
    said, x = index(session(COPIES[0])), index(document)
    for n in range(2):
        text = f'Guide {n}: the quokka gateway retries a failed delivery.'
        platform.append(index({'class': 'platform_document', 'text': text, 'reference': {
            'commit': 'c' * 40, 'path': f'docs/{n}.md', 'lineStart': 1, 'lineEnd': 1, 'offset': 0,
            'end': len(text)}}))
    ranked([said, x])
    answered(client, QUESTION, sessionCap=0)
    answered(client, QUESTION)
    assert seeded_from == [[x], [said]]
    # A project passage after the first limit * 2 is no seed, as today.
    seeded_from.clear()
    ranked([*platform, x])
    answered(client, QUESTION, limit=1)
    answered(client, QUESTION, limit=2)
    # The cap applies before that cut.
    ranked([said, platform[0], x])
    answered(client, QUESTION, limit=1, sessionCap=0)
    assert seeded_from == [[], [x], [x]]


@through_the_route
def test_req06_a_corpus_with_no_copies_is_answered_as_the_ranking_orders_it(client, redis_client, closed_core):
    from retrieval import ranking
    for text in DISTINCT:
        index(library(text))
        index(session(f'User: I read that {text}\n'))
    order = [c.unit_id for c in ranking.fuse(ranking.rankings(QUESTION, limit=20))]
    assert len(order) == 6
    for limit in (1, 2, 3, 10):
        body = answered(client, QUESTION, limit=limit)
        assert [p['unitId'] for p in body['passages']] == order[:limit]
        assert all('sources' not in p for p in body['passages'])


@through_the_route
def test_req07_the_threshold_is_recorded_with_every_query(client, redis_client, closed_core):
    copies = {index(session(text)) for text in COPIES[:2]}
    before = QueryLog.objects.create(question='x', scope_declared=None, scopes_searched=['project'],
                                     parameters={'limit': 10}, response={}, index_incomplete=False)
    body = answered(client, QUESTION)
    row = QueryLog.objects.get(id=body['queryId'])
    assert {s['unitId'] for s in body['passages'][0]['sources']} == copies
    assert row.response['passages'][0]['sources'] == body['passages'][0]['sources']
    assert row.parameters['nearDuplicateMaxChangedWords'] == 0
    nothing = answered(client, 'Which wallpaper did Napoleon choose?')
    assert QueryLog.objects.get(id=nothing['queryId']).parameters['nearDuplicateMaxChangedWords'] == 0
    before.refresh_from_db()
    assert before.parameters == {'limit': 10}
