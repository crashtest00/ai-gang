"""Semantic Retrieval REQ-04: related passages form a third ranking fused
with V6's two; the declared values are live; everything V6 does to a
candidate applies to a related one (withholding, session weighting and the
session cap); a passage selected both ways appears once. Through the real
route, interface and index (tests/test_semantic_retrieval_support.py)."""

import pytest

from retrieval import ranking, selection
from tests.index_support import asst, chained, prompt, text_block
from tests.retrieval_evalset import QUESTIONS
from tests.support import Session, cost_state, enqueue
from tests.test_semantic_retrieval_support import (  # noqa: F401 - fixtures
    _production_cache_is_fresh, answered, archive_api, checkout, core, corpus, deployment, layer, meta_core,
    redis_client, related_units, unit_lines)

pytestmark = pytest.mark.django_db(transaction=True)

NOTHING = next(q.text for q in QUESTIONS if not q.relevant)
QUESTION = 'Who is invoiced when a trailer is sent to the standby lane?'


def _scores(body):
    return [(p['unitId'], p['score']) for p in body['passages']]


def test_req04_each_declared_value_is_live(client, layer, corpus, monkeypatch):
    W = corpus['W']
    declared = _scores(answered(client, QUESTION, workItemId=W))
    assert declared
    monkeypatch.setattr(selection, 'SEED_COUNT', selection.SEED_COUNT + 2)  # K
    assert _scores(answered(client, QUESTION, workItemId=W)) != declared
    monkeypatch.undo()
    monkeypatch.setattr(ranking, 'RELATED_CAP', 1)                        # the cap
    capped = answered(client, QUESTION, workItemId=W)
    assert _scores(capped) != declared
    # A unit the relations reached beyond the cap entered no ranking through them, so it lists no path.
    assert len(related_units(capped)) == 1
    monkeypatch.undo()
    monkeypatch.setattr(selection, 'RELATIONS', tuple(reversed(selection.RELATIONS)))   # the ordering
    assert _scores(answered(client, QUESTION, workItemId=W)) != declared
    monkeypatch.undo()
    monkeypatch.setattr(ranking, 'RRF_K', 10)                             # the fusion's constant
    assert _scores(answered(client, QUESTION, workItemId=W)) != declared
    monkeypatch.undo()
    assert _scores(answered(client, QUESTION, workItemId=W)) == declared


def test_req04_a_passage_selected_by_wording_and_a_relation_appears_once_with_both_reasons(client, layer, corpus):
    body = answered(client, QUESTION, workItemId=corpus['W'])
    ids = [p['unitId'] for p in body['passages']]
    assert len(ids) == len(set(ids))
    r = next(p for p in body['passages'] if unit_lines(p['unitId']) == (corpus['alpha'], 18, 30))
    assert r['selectedBy'][0] == 'text'
    assert any(path != 'text' and path['steps'] and path['steps'][-1]['entity'] == 'FEATURE-ALPHA#REQ-04'
               for path in r['selectedBy'])


def test_req04_a_related_passage_whose_artifact_was_deleted_is_withheld_with_its_reason(client, layer, corpus):
    W = corpus['W']
    gamma = [u for u in related_units(answered(client, NOTHING, workItemId=W)) if unit_lines(u)[0] == corpus['gamma']]
    assert gamma
    with layer.core.lock:                     # Core deletes the artifact; neither the index nor the layer has followed
        layer.core.artifacts.pop(corpus['gamma'])
    body = answered(client, NOTHING, workItemId=W)
    assert not {p['unitId'] for p in body['passages']} & set(gamma)
    withheld = {w['unitId']: w['reason'] for w in body['withheld']}
    assert set(gamma) <= set(withheld)
    assert {withheld[u] for u in gamma} == {'its source no longer exists'}


@pytest.fixture
def related_session(layer, corpus, roots, copier):
    """A session archived and indexed, related to R by a promoted fact about
    both, so seed W reaches its units in two hops."""
    harness, _ = roots
    session = Session(harness)
    session.append([enqueue()] + chained(prompt('Check the standby lane signage at the north gate.'),
                                         asst('m1', text_block('The standby lane signs were repainted.')))
                   + [cost_state()])
    copier.reconcile()
    layer.settle()
    fact = layer.enter('The standby lane signs were checked in a session.',
                       [layer.entity(corpus['alpha'], 'REQ-04'), f'urn:vertair:session:{session.id}'],
                       [{'artifactId': corpus['alpha'], 'lineStart': 19, 'lineEnd': 19}])
    assert fact.status == 201, fact.body
    assert layer.promote(fact.json['id']).status == 200
    layer.settle()
    return session.id


def test_req04_the_session_cap_and_weight_apply_to_related_passages(client, layer, corpus, related_session):
    W = corpus['W']
    body = answered(client, NOTHING, workItemId=W, limit=20)
    sessions = [p for p in body['passages'] if p['class'] == 'session']
    assert sessions and all('text' not in p['selectedBy'] for p in sessions)
    assert any(step['entity'] == related_session for p in sessions for path in p['selectedBy']
               for step in path['steps'])
    capped = answered(client, NOTHING, workItemId=W, limit=20, sessionCap=0)
    assert capped['passages'] and not [p for p in capped['passages'] if p['class'] == 'session']
    weighted = answered(client, NOTHING, workItemId=W, limit=20, sessionWeight=0.5)
    by_unit = {p['unitId']: p['score'] for p in body['passages']}
    for passage in [p for p in weighted['passages'] if p['class'] == 'session']:
        assert passage['score'] == pytest.approx(by_unit[passage['unitId']] * 0.5, abs=1e-4)
