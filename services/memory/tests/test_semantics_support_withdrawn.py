"""Projection Integrity REQ-10 and REQ-11: what is left when a statement's
support is withdrawn. An inferred statement stands while one of its
justifications does, and an extraction that Core's record has outrun
supports nothing."""

import pytest

from semantics.declarations.events import STREAM, MetadataConsumer
from tests.extraction_support import REDIS_TEST_URL
from tests.semantics_support import (
    AIG_CITES, BASE, dataset, doc_iri, document, has, later, make_registry, new_id, open_semantics, record, sources_of,
    write_profile)
from tests.test_semantics_specifications_support import (  # noqa: F401 - fixtures
    _production_cache_is_fresh, fixture_text, meta_core, spec)
from tests.test_semantics_declarations_support import stream  # noqa: F401 - fixture

pytestmark = pytest.mark.django_db(transaction=True)


# --- REQ-10: one withdrawn support leaves the other -----------------------------

def test_an_inference_with_two_supporting_documents_outlives_the_withdrawal_of_one(tmp_path):
    a, b, c, d = (new_id() for _ in range(4))
    record(a, document('A-ID', 'Doc A'))
    record(b, document('B-ID', 'Doc B', cites=['A-ID']))
    record(c, document('C-ID', 'Doc C', cites=['B-ID', 'D-ID']))
    record(d, document('D-ID', 'Doc D', cites=['A-ID']))
    semantics = open_semantics(
        tmp_path / 'store', write_profile(tmp_path / 'p', base=BASE + 'aig:cites a owl:TransitiveProperty .\n'),
        make_registry())
    inferred = (doc_iri(c), AIG_CITES, doc_iri(a))
    assert has(semantics.store, *inferred)
    # C cites B on line 7 and D on line 8; B and D each cite A on line 7.
    assert sources_of(semantics.store, *inferred) == {(c, 7), (b, 7), (c, 8), (d, 7)}

    record(d, document('D-ID', 'Doc D'), updated_at=later())
    semantics.step()
    assert not has(semantics.store, doc_iri(d), AIG_CITES, doc_iri(a))
    assert has(semantics.store, *inferred)
    assert sources_of(semantics.store, *inferred) == {(c, 7), (b, 7)}

    incremental = dataset(semantics.store)
    semantics.rebuild()
    assert dataset(semantics.store) == incremental
    assert sources_of(semantics.store, *inferred) == {(c, 7), (b, 7)}

    record(b, document('B-ID', 'Doc B'), updated_at=later())  # and with the last support gone, so is it
    semantics.step()
    assert not has(semantics.store, *inferred)


# --- REQ-11: an outdated extraction derives nothing -------------------------------

def _pass(layer):
    """One pass of run_semantics's loop, with no catch-up read of Core."""
    layer.semantics.step()
    layer.endpoint.sync()


def _served_with_stamp(layer, artifact, updated_at):
    """The predicates of every served statement with a source reference to
    the artifact's extraction of that ``updatedAt``."""
    rows = layer.rows(f'''
        SELECT ?p ?updated WHERE {{
          GRAPH ?g {{ ?s ?p ?o }}
          ?g aig:sourceReference ?r .
          ?r aig:artifactId "{artifact}" ; aig:sourceUpdatedAt ?updated }}''')
    wanted = updated_at.isoformat().replace('+00:00', 'Z')
    return {row['p'].rsplit(':', 1)[-1] for row in rows if row['updated'] == wanted}


def _locals(layer, artifact):
    return {r['v'] for r in layer.rows(
        f'SELECT ?v WHERE {{ ?e aig:inDocument <urn:vertair:artifact:{artifact}> ; aig:localIdentifier ?v }}')}


def _cited(layer, artifact):
    """What the entities of ``artifact`` cite outside it."""
    return {(r['from'], r['to']) for r in layer.rows(f'''
        SELECT ?from ?to WHERE {{
          ?s aig:cites ?o . ?s aig:inDocument <urn:vertair:artifact:{artifact}> ; aig:localIdentifier ?from .
          ?o aig:inDocument ?other ; aig:localIdentifier ?to
          FILTER(?other != <urn:vertair:artifact:{artifact}>) }}''')}


def test_the_sections_items_and_citations_of_a_replaced_file_are_not_served_until_it_is_extracted_again(
        spec, stream):
    from extraction.models import ExtractionRecord
    text = fixture_text('citing.md') + '\n- **AC-07** — An item of the first text.\n'
    spec.upload('fixture.md')
    citing = spec.upload('citing.md', text=text)
    consumer = MetadataConsumer(spec.cache, REDIS_TEST_URL, 'test-consumer')
    consumer.ensure_group()
    spec.settle()
    old_stamp = ExtractionRecord.objects.get(artifact_id=citing).source_updated_at
    assert _locals(spec, citing) == {'REQ-01', 'REQ-03', 'AC-07'}
    assert _cited(spec, citing) == {('REQ-01', 'REQ-02'), ('REQ-01', 'REQ-03')}
    assert {'cites', 'localIdentifier', 'documentIdentifier', 'title'} <= _served_with_stamp(spec, citing, old_stamp)

    new_stamp = spec.core.reupload(citing)
    assert new_stamp > old_stamp
    stream.xadd(STREAM, spec.core.uploaded_event(citing, 'replaced'))
    assert consumer.poll(block_ms=0) == 1
    _pass(spec)
    assert _served_with_stamp(spec, citing, old_stamp) == set()
    assert _locals(spec, citing) == set() and _cited(spec, citing) == set()
    # What Core's own record says does not come from the extraction.
    assert spec.rows(f'SELECT ?t WHERE {{ <urn:vertair:artifact:{citing}> <http://purl.org/dc/terms/type> ?t }}')

    record(citing, '# Citing Fixture\n\n| Field | Value |\n| --- | --- |\n| Document ID | FEATURE-CITING |\n\n'
                   '## REQ-05 — The new text\nIt cites FEATURE-FIXTURE#REQ-01.\n',
           updated_at=new_stamp, filename='citing.md')
    _pass(spec)
    assert _locals(spec, citing) == {'REQ-05'}
    assert _cited(spec, citing) == {('REQ-05', 'REQ-01')}
    assert 'cites' in _served_with_stamp(spec, citing, new_stamp)
    assert _served_with_stamp(spec, citing, old_stamp) == set()
