"""Semantic Retrieval REQ-01 (seeds and ``workItemId``) and REQ-05 (every
passage says why it was selected), through memory-api's real ``/retrieve``
route, ``related.rq`` through the real semantic query interface, and the real
index (tests/test_semantic_retrieval_support.py)."""

import json
import urllib.request

import pytest

from extraction.models import ExtractionRecord
from retrieval import selection
from retrieval.models import QueryLog
from tests.retrieval_evalset import QUESTIONS
from tests.test_semantic_retrieval_support import (  # noqa: F401 - fixtures
    _production_cache_is_fresh, answered, archive_api, ask, checkout, core, corpus, deployment, layer, meta_core,
    off, redis_client, related_units, unit_lines)

pytestmark = pytest.mark.django_db(transaction=True)

NO_ANSWER = next(q.text for q in QUESTIONS if not q.relevant)


def _passage_identity(corpus, unit_id):
    """The entity REQ-01's table names for a passage of the fixture corpus:
    the innermost entity whose span holds it (each document's spans are in
    tests/test_semantic_retrieval_support.py), or a record's entity."""
    from index.models import IndexUnit
    unit = IndexUnit.objects.get(pk=unit_id)
    if unit.source_class == 'work_item':
        return unit.reference['workItemId']
    by_artifact = {v: k for k, v in corpus.items() if isinstance(v, str)}
    name = by_artifact.get(unit.reference.get('artifactId'))
    spans = {
        'alpha': [('FEATURE-ALPHA#REQ-03', 10, 17), ('FEATURE-ALPHA#REQ-04', 18, 30), ('FEATURE-ALPHA#REQ-05', 31, 38)],
        'beta': [('FEATURE-BETA#REQ-06', 10, 17), ('FEATURE-BETA#REQ-07', 18, 43), ('FEATURE-BETA#REQ-08', 44, 51)],
        'gamma': [('FEATURE-GAMMA#REQ-02', 10, 18)],
        'delta': [('FEATURE-DELTA#REQ-02', 10, 17), ('FEATURE-DELTA#REQ-09', 18, 25)],
        'epsilon': [('FEATURE-EPSILON#REQ-01', 10, 18)],
    }.get(name)
    if spans is None:
        return None
    start, end = unit.reference['lineStart'], unit.reference['lineEnd']
    inside = [identity for identity, first, last in spans if first <= start and end <= last]
    return inside[0] if inside else {'alpha': 'FEATURE-ALPHA', 'beta': 'FEATURE-BETA', 'gamma': 'FEATURE-GAMMA',
                                     'delta': 'FEATURE-DELTA', 'epsilon': 'FEATURE-EPSILON'}[name]


# --- REQ-01 ----------------------------------------------------------------------------------

def test_req01_a_work_item_an_identifier_and_v6s_top_passages_each_seed(client, layer, corpus, settings):
    W = corpus['W']
    by_work_item = answered(client, 'Where do trailers wait?', workItemId=W)['semantic']
    assert {'entity': W, 'from': 'workItemId'} in by_work_item['seeds']
    assert by_work_item['used'] is True and by_work_item['unresolvedSeeds'] == []

    by_identifier = answered(client, 'What does FEATURE-ALPHA#REQ-04 require?')['semantic']
    assert {'entity': 'FEATURE-ALPHA#REQ-04', 'from': 'question'} in by_identifier['seeds']

    # A question that names no identifier: for each of V6's top K project
    # passages, the entity REQ-01's table names for it.
    question = 'Who is invoiced when a trailer is sent to the standby lane?'
    off(settings)
    v6 = answered(client, question)
    settings.MEMORY_SEMANTIC_SELECTION = 'on'
    body = answered(client, question)
    expected = []
    for passage in [p for p in v6['passages'] if p['scope'] == 'project'][:selection.SEED_COUNT]:
        identity = _passage_identity(corpus, passage['unitId'])
        if identity is not None and {'entity': identity, 'from': 'ranking'} not in expected:
            expected.append({'entity': identity, 'from': 'ranking'})
    assert expected
    assert [s for s in body['semantic']['seeds'] if s['from'] == 'ranking'] == expected


def test_req01_workitemid_is_validated_and_an_unknown_one_is_answered_and_listed(client, layer, corpus):
    status, body = ask(client, 'Where do trailers wait?', workItemId='not-an-id')
    assert status == 400 and 'workItemId' in body['error']
    for malformed in (12, '', 'urn:uuid:' + corpus['W'], corpus['W'][:-1]):
        status, body = ask(client, 'Where do trailers wait?', workItemId=malformed)
        assert status == 400 and 'workItemId' in body['error'], malformed
    unknown = '7d0c1a52-0d4f-4e0b-9b8e-2f6f1d3c9a10'
    status, body = ask(client, 'Where do trailers wait?', workItemId=unknown)
    assert status == 200 and body['semantic']['unresolvedSeeds'] == [unknown]
    assert {'entity': unknown, 'from': 'workItemId'} not in body['semantic']['seeds']
    # The GET form takes the same field.
    response = client.get('/retrieve', {'question': 'Where do trailers wait?', 'workItemId': 'not-an-id'})
    assert response.status_code == 400 and 'workItemId' in response.json()['error']


def test_req01_a_no_answer_question_is_still_answered_with_nothing(client, layer, corpus, settings):
    off(settings)
    assert answered(client, NO_ANSWER)['passages'] == []
    settings.MEMORY_SEMANTIC_SELECTION = 'on'
    body = answered(client, NO_ANSWER)
    assert body['passages'] == [] and body['semantic']['seeds'] == []


# --- REQ-05 ----------------------------------------------------------------------------------

def _source_supports(layer, corpus, step):
    """Follow a step's source reference and confirm the source's content
    there supports the step, as AC-06 follows a query result's."""
    source = step['source']
    if step['relation'] == 'cited-by':
        text = ExtractionRecord.objects.get(artifact_id=source['artifactId']).text.split('\n')
        cited = text[int(source['lineStart']) - 1]
        return 'FEATURE-ALPHA#REQ-04' in cited or 'FEATURE-BETA#REQ-07' in cited
    if step['relation'] == 'implements':
        work_item = json.loads(urllib.request.urlopen(f"{layer.fake.url}/work-items/{source['recordId']}").read())
        link = work_item['specification_link']
        return source['recordClass'] == 'work_item' and link['requirement_id'] == step['entity'].split('#')[1]
    if step['relation'] == 'promoted-fact':
        assertion = layer.read(source['recordId']).json
        return source['recordClass'] == 'assertion' and assertion['state'] == 'promoted'
    if step['relation'] == 'evidence':
        assertion_id = step['entity'].rsplit(':', 1)[1]
        assertion = layer.read(assertion_id).json
        return any(e.get('artifactId') == source['artifactId'] and e.get('lineStart') == int(source['lineStart'])
                   for e in assertion['evidence'])
    return False


def test_req05_every_passage_says_why_and_every_step_is_supported_by_its_source(client, layer, corpus):
    body = answered(client, 'Who is invoiced when a trailer is sent to the standby lane?', workItemId=corpus['W'])
    assert body['passages']
    for passage in body['passages']:
        assert passage['selectedBy'], passage
        for reason in passage['selectedBy']:
            if reason == 'text':
                continue
            assert set(reason) == {'seed', 'steps'}
            for step in reason['steps']:
                assert set(step) == {'relation', 'entity', 'category', 'source'}
                assert step['category'] in ('derived fact', 'promoted fact')
                assert _source_supports(layer, corpus, step), step
    # A path carries identities and relation names, never a statement's or
    # a claim's text.
    assert 'The standby lane is watched by the gate log.' not in json.dumps(
        [p['selectedBy'] for p in body['passages']])
    related = related_units(body)
    assert related, 'nothing was selected through a relation'


def test_req05_selectedby_and_semantic_are_recovered_from_the_query_log(client, layer, corpus):
    body = answered(client, 'Who is invoiced when a trailer is sent to the standby lane?', workItemId=corpus['W'])
    recovered = client.get(f"/retrieve/queries/{body['queryId']}").json()
    assert recovered['response']['semantic'] == body['semantic']
    assert [p['selectedBy'] for p in recovered['response']['passages']] == [p['selectedBy'] for p in body['passages']]
    assert recovered['parameters']['semanticSelection'] == 'on'
    assert recovered['parameters']['workItemId'] == corpus['W']
    assert body['semantic']['queryRecords']
    for record in body['semantic']['queryRecords']:
        read = json.loads(urllib.request.urlopen(f'{layer.url}/sparql/queries/{record}').read())
        assert read['queryRecord'] == record and read['status'] == 200
        assert 'related' in read['text']
    assert QueryLog.objects.get(pk=body['queryId']).parameters['semanticSelection'] == 'on'
