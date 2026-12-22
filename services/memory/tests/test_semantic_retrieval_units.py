"""Semantic Retrieval REQ-03: from a related entity or statement to passages
of V6's index — spans, citing lines, a work item's own units, the stamp
check, and a promoted fact's evidence judged by its text — through the real
route, interface and index (tests/test_semantic_retrieval_support.py)."""

import pytest

from extraction.models import ExtractionRecord
from index.models import IndexUnit
from semantics.records.names import delivery_node, normalize_reference
from tests.retrieval_evalset import QUESTIONS
from tests.test_semantic_retrieval_support import (  # noqa: F401 - fixtures
    _production_cache_is_fresh, answered, archive_api, checkout, core, corpus, deployment, layer, meta_core,
    redis_client, related_units, unit_lines)

pytestmark = pytest.mark.django_db(transaction=True)

# A question V6 abstains on, so every passage below is selected through a relation.
NOTHING = next(q.text for q in QUESTIONS if not q.relevant)


def _ending(body, relation=None, entity=None, hops=None):
    """Units selected by a path whose last step is ``relation`` (None: a
    0-hop path) reaching ``entity``."""
    found = set()
    for unit_id, paths in related_units(body).items():
        for path in paths:
            steps = path['steps']
            if hops is not None and len(steps) != hops:
                continue
            if relation is None and steps:
                continue
            if relation is not None and (not steps or steps[-1]['relation'] != relation):
                continue
            if entity is not None and (steps[-1]['entity'] if steps else path['seed']) != entity:
                continue
            found.add(unit_id)
    return found


def _overlapping(artifact, first, last):
    return {u.pk for u in IndexUnit.objects.filter(reference__artifactId=artifact, current=True)
            if u.reference['lineEnd'] >= first and u.reference['lineStart'] <= last}


def test_req03_a_span_a_citing_line_and_a_work_items_own_units(client, layer, corpus):
    W = corpus['W']
    layer.comment(W, 'The north gate radio is broken.')
    layer.delivery(W, 'pull_request', 'https://git.example.com/acme/yard/pull/9')
    layer.settle()
    body = answered(client, NOTHING, workItemId=W)
    assert body['passages'] and all('text' not in p['selectedBy'] for p in body['passages'])

    # R, FEATURE-ALPHA#REQ-04, on line 18: lines 18 to 30, the line before the next heading outside it.
    r_units = _ending(body, 'implements', 'FEATURE-ALPHA#REQ-04')
    assert r_units == _overlapping(corpus['alpha'], 18, 30) and len(r_units) == 1
    assert {unit_lines(u) for u in r_units} == {(corpus['alpha'], 18, 30)}
    # The citing statement on line 40 of beta: the unit holding line 40, and no other unit of beta.
    cited = _ending(body, 'cited-by', 'FEATURE-BETA#REQ-07')
    assert {unit_lines(u) for u in cited} == {(corpus['beta'], 37, 43)}
    assert {u for u in related_units(body) if unit_lines(u)[0] == corpus['beta']} == cited
    # W's own work-item units; its comment's and delivery artifact's units also carry its id and are not selected.
    own = {u.pk for u in IndexUnit.objects.filter(source_class='work_item', work_item_id=W)}
    assert own and _ending(body, None, W) == own
    others = set(IndexUnit.objects.filter(work_item_id=W).exclude(source_class='work_item').values_list('pk', flat=True))
    assert others and not others & set(related_units(body))
    # The fact's other entity, FEATURE-DELTA#REQ-02 (line 10, up to REQ-09 on line 18), and its evidence (18-19).
    assert {unit_lines(u) for u in _ending(body, 'promoted-fact', 'FEATURE-DELTA#REQ-02')} == {(corpus['delta'], 1, 17)}
    assert {unit_lines(u) for u in _ending(body, 'evidence')} == {(corpus['delta'], 18, 25)}


def _reupload(layer, artifact, change):
    """A new upload of ``artifact`` whose extraction holds the old text with
    ``change`` (line number -> new line) applied."""
    lines = ExtractionRecord.objects.get(artifact_id=artifact).text.split('\n')
    for number, text in change.items():
        lines[number - 1] = text
    layer.reupload(artifact, '\n'.join(lines))


def test_req03_a_reupload_the_index_has_not_followed_is_not_selected_and_is_reported(client, layer, corpus):
    W = corpus['W']
    before = answered(client, NOTHING, workItemId=W)
    assert _ending(before, 'cited-by', 'FEATURE-BETA#REQ-07')
    _reupload(layer, corpus['beta'], {12: 'Pallets in storage are counted again at a second snapshot at noon.'})
    layer.settle(index=False)       # the layer has derived the new extraction; the index has not followed
    body = answered(client, NOTHING, workItemId=W)
    assert not {u for u in related_units(body) if unit_lines(u)[0] == corpus['beta']}
    assert body['incomplete'] is True
    assert any(corpus['beta'] in reason and 'different extractions' in reason for reason in body['incompleteReasons'])
    # Once the index follows, the relation selects beta's unit again, and nothing is reported.
    layer.settle()
    after = answered(client, NOTHING, workItemId=W)
    (artifact, first, last), = {unit_lines(u) for u in _ending(after, 'cited-by', 'FEATURE-BETA#REQ-07')}
    assert artifact == corpus['beta'] and first <= 40 <= last
    assert not any('different extractions' in reason for reason in after['incompleteReasons'])


def test_req03_a_promoted_facts_evidence_selects_by_its_text_until_its_lines_change(client, layer, corpus):
    W = corpus['W']
    # A change outside the evidence's lines (18-19): within both freshness bounds, still selected through the fact.
    _reupload(layer, corpus['delta'], {22: 'The queue alarm sounds in the gatehouse and in the dock office.'})
    layer.settle()
    body = answered(client, NOTHING, workItemId=W)
    assert {unit_lines(u) for u in _ending(body, 'evidence')} == {(corpus['delta'], 18, 25)}
    assert not any('different extractions' in reason for reason in body['incompleteReasons'])
    # The evidence's own lines change: once the fact is marked, the passage is no longer selected through it.
    _reupload(layer, corpus['delta'], {18: '### REQ-09 — Queue siren'})
    layer.settle()
    marked = layer.assertions(layer.entity(corpus['alpha'], 'REQ-04'))
    assert any(row['evidenceChanged'] == 'true' for row in marked)
    body = answered(client, NOTHING, workItemId=W)
    assert not _ending(body, 'evidence')
    # The fact is still promoted: its other entity is still reached.
    assert _ending(body, 'promoted-fact', 'FEATURE-DELTA#REQ-02')


def test_req03_a_delivery_artifact_and_a_record_location_evidence_become_their_records_units(client, layer, corpus):
    W, R = corpus['W'], layer.entity(corpus['alpha'], 'REQ-04')
    comment = layer.comment(W, 'The gate radio relays every standby call to the dock office.')
    url = 'https://git.example.com/Acme/Yard/pull/9'
    row = layer.delivery(W, 'pull_request', url)
    layer.settle()
    reference = normalize_reference(url)
    fact = layer.enter('The standby lane was built in one pull request.',
                       [R, delivery_node('pull_request', reference).value],
                       [{'owner': 'core', 'recordClass': 'work_item', 'recordId': W,
                         'recordField': f'comments[{comment}].body'}])
    assert fact.status == 201, fact.body
    assert layer.promote(fact.json['id']).status == 200
    layer.settle()
    body = answered(client, NOTHING, workItemId=W, limit=50)
    # The pull request, named by its reference, becomes the units of the row its aig:produced was read from.
    delivered = {u.pk for u in IndexUnit.objects.filter(reference__deliveryArtifactId=row)}
    assert delivered and _ending(body, 'promoted-fact', reference) == delivered
    # The evidence, a field of a comment read through its work item, becomes the comment's units.
    commented = {u.pk for u in IndexUnit.objects.filter(reference__commentId=comment)}
    assert commented and _ending(body, 'evidence', f"urn:vertair:assertion:{fact.json['id']}") == commented
