"""Semantic Retrieval REQ-02 (and REQ-06's half in the query): the relations
a selection follows, as the one documented query ``related.rq`` returns them,
run from its shipped file through the real semantic query interface over the
real layer (tests/test_semantic_retrieval_support.py's fixture corpus)."""

import pytest

from index.models import IndexUnit
from retrieval import seeds, selection, units
from tests.test_semantic_retrieval_support import (  # noqa: F401 - fixtures
    AIG, _production_cache_is_fresh, archive_api, checkout, core, corpus, deployment, layer, meta_core,
    redis_client)

pytestmark = pytest.mark.django_db(transaction=True)

DERIVED, PROMOTED = AIG + 'DerivedFact', AIG + 'PromotedFact'


def related(layer, seed_rows=(), passage_rows=()) -> list[dict]:
    """related.rq from its file, parameters written as the route writes them."""
    return layer.sparql(selection.bind(list(seed_rows), list(passage_rows)), how='direct').rows()


def paths(rows) -> set:
    """(hops, relations, what the path ends on) for every row."""
    return {(int(r['hops']), tuple(r[f'rel{n}'] for n in (1, 2)[:int(r['hops'])]), r['targetIdentity'])
            for r in rows}


def test_from_a_work_item_it_reaches_r_the_citing_statements_and_the_promoted_fact_within_two_hops(layer, corpus):
    rows = related(layer, [seeds.work_item(corpus['W'])])
    found = paths(rows)
    W = corpus['W']
    assert (0, (), W) in found                                                     # itself
    assert (1, ('implements',), 'FEATURE-ALPHA#REQ-04') in found                   # R, one hop
    assert (2, ('implements', 'cited-by'), 'FEATURE-BETA#REQ-07') in found         # both citing statements
    assert (2, ('implements', 'cited-by'), 'FEATURE-GAMMA#REQ-02') in found
    assert (2, ('implements', 'promoted-fact'), 'FEATURE-DELTA#REQ-02') in found   # the fact's other entity
    assert (2, ('implements', 'evidence'), f"urn:vertair:assertion:{corpus['fact']}") in found   # and its evidence
    # Nothing from the third document, three hops away; nothing beyond two hops.
    assert not any('EPSILON' in str(value) for row in rows for value in row.values())
    assert max(int(r['hops']) for r in rows) == 2
    citing = {(r['artifact2'], r['lineStart2']) for r in rows if r.get('rel2') == 'cited-by'}
    assert citing == {(corpus['beta'], '40'), (corpus['gamma'], '17')}
    evidence = [r for r in rows if r.get('rel2') == 'evidence']
    assert {(r['artifact2'], r['lineStart2'], r['lineEnd2']) for r in evidence} == {(corpus['delta'], '18', '19')}


def test_every_step_carries_its_category_and_source_reference(layer, corpus):
    rows = related(layer, [seeds.work_item(corpus['W'])])
    for row in rows:
        for n in (1, 2)[:int(row['hops'])]:
            assert row[f'cat{n}'] in (DERIVED, PROMOTED), row
            assert row.get(f'artifact{n}') or row.get(f'coreRecord{n}'), row
            assert row[f'identity{n}'], row
    steps = {(r['rel1'], r['cat1']) for r in rows if int(r['hops']) >= 1}
    assert ('implements', DERIVED) in steps
    second = {(r['rel2'], r['cat2']) for r in rows if int(r['hops']) == 2}
    assert {('cited-by', DERIVED), ('promoted-fact', PROMOTED), ('evidence', PROMOTED)} <= second
    implements = next(r for r in rows if r['rel1'] == 'implements')
    assert implements['coreRecord1'].startswith(f"core:work_item:{corpus['W']}#")


def test_a_question_identifier_and_a_document_identifier_seed_by_identity(layer, corpus):
    rows = related(layer, seeds.from_question('What cites FEATURE-ALPHA#REQ-04 and FEATURE-DELTA?'))
    seeded = {(r['seedIdentity'], r['seedFrom']) for r in rows if int(r['hops']) == 0}
    assert seeded == {('FEATURE-ALPHA#REQ-04', 'question'), ('FEATURE-DELTA', 'question')}
    found = paths(rows)
    assert (1, ('cited-by',), 'FEATURE-BETA#REQ-07') in found
    assert (1, ('promoted-fact',), 'FEATURE-DELTA#REQ-02') in found


def test_a_passage_seeds_from_the_innermost_entity_whose_span_holds_it(layer, corpus):
    alpha = f"<urn:vertair:artifact:{corpus['alpha']}>"
    rows = related(layer, passage_rows=[
        seeds.Seed('"unit:1"', 'ranking', (alpha, 18, 30), 1),     # R's span exactly: R
        seeds.Seed('"unit:2"', 'ranking', (alpha, 25, 25), 2),     # AC-07's line: AC-07, under R
        seeds.Seed('"unit:3"', 'ranking', (alpha, 1, 17), 3),      # the header and REQ-03: the document's §1? no
        seeds.Seed('"unit:4"', 'ranking', (alpha, 1, 3), 4)])      # the header only: the document
    seeded = {r['seedKey']: r['seedIdentity'] for r in rows if int(r['hops']) == 0}
    assert seeded['unit:1'] == 'FEATURE-ALPHA#REQ-04'
    assert seeded['unit:2'] == 'FEATURE-ALPHA#AC-07'
    assert seeded['unit:4'] == 'FEATURE-ALPHA'
    # Lines 1-17 span the header and REQ-03, which only the document holds whole.
    assert seeded['unit:3'] == 'FEATURE-ALPHA'


def test_an_untyped_passage_and_an_unknown_work_item_seed_nothing(layer, corpus):
    notes = f"<urn:vertair:artifact:{corpus['notes']}>"
    rows = related(layer, [seeds.work_item('00000000-0000-4000-8000-000000000000')],
                   [seeds.Seed('"unit:9"', 'ranking', (notes, 3, 8), 9)])
    assert rows == []


def test_a_span_ends_before_the_next_entity_not_under_it(layer, corpus):
    rows = related(layer, [seeds.work_item(corpus['W'])])
    r = next(r for r in rows if r['targetIdentity'] == 'FEATURE-ALPHA#REQ-04')
    assert int(r['targetLine']) == 18 and int(r['spanNext']) == 31
    assert r['targetArtifact'] == corpus['alpha'] and r['targetUpdatedAt'] and r['targetSha256']
    # Build brief I-05: the layer writes the stamp as an xsd:dateTime and the index as Python's isoformat;
    # the strings differ and the instants are equal, which is how retrieval.units compares them.
    unit = IndexUnit.objects.filter(reference__artifactId=corpus['alpha']).first()
    assert r['targetUpdatedAt'] != unit.reference['stamp']['updatedAt']
    assert units.same_instant(r['targetUpdatedAt'], unit.reference['stamp']['updatedAt'])
    assert r['targetSha256'] == unit.reference['stamp']['sha256']
