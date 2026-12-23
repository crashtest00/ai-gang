"""The documented queries (Semantic Query Interface REQ-05, REQ-07),
each run from its shipped file through the endpoint, over constructed
statements in the profile's vocabulary (build brief §1: their end-to-end
runs over parsed documents are tracks 5's and 6's).

The corpus (``corpus``): FEATURE-A's REQ-01 has GOAL-01 and REQ-03 under it
and names three paths; FEATURE-B's REQ-05 and FEATURE-A's REQ-02 cite
REQ-01; FEATURE-C's GOAL-02 cites GOAL-01; FEATURE-A's REQ-03 cites
FEATURE-B's REQ-05; FEATURE-C's REQ-07 names REQ-01's three paths and
FEATURE-B's REQ-05 two of them.
"""

import pytest
from pyoxigraph import NamedNode

from extraction.models import ExtractionRecord
from tests.test_semantics_query_support import (  # noqa: F401 - fixtures
    DOCUMENTED, QUERIES, _production_cache_is_fresh, corpus, documented, entity_iri, meta_core, served)

pytestmark = pytest.mark.django_db(transaction=True)

AIG = 'urn:vertair:ontology:'
DERIVED_FACT = AIG + 'DerivedFact'


def _doc(artifact):
    return f'urn:vertair:artifact:{artifact}'


def _ent(artifact, local):
    return entity_iri(artifact, local).value


def _line_text(artifact, line):
    return ExtractionRecord.objects.get(artifact_id=artifact).text.split('\n')[int(line) - 1]


def _every_row_carries_category_and_source(rows):
    assert rows
    for row in rows:
        assert row['category'] == DERIVED_FACT, row
        assert row.get('source', '').startswith('urn:vertair:semantics:source:'), row


def test_the_documented_queries_ship_as_sparql_files():
    assert sorted(p.stem for p in QUERIES.glob('*.rq')) == sorted(DOCUMENTED)


@pytest.mark.parametrize('name', DOCUMENTED)
def test_each_documented_query_runs_over_the_endpoint_and_carries_category_and_source(served, name):
    ids = corpus(served)
    served.core.upload(None)          # an untyped library file, for untyped's count
    served.settle()
    if name == 'related':   # its parameters are rows of seeds (test_semantic_retrieval_related.py); none: no row
        assert served.sparql(documented(name), how='direct').rows() == []
        return
    entity = None if name in ('check', 'untyped') else entity_iri(ids['A'], 'REQ-01')
    rows = served.run(name, entity)
    if name in ('trace', 'assertions'):   # over this corpus, which holds no work item and no assertion, nothing
        assert rows == []                  # (test_semantics_records_*, test_semantics_assertions_*)
        return
    _every_row_carries_category_and_source(rows)


# --- get ------------------------------------------------------------------------------

def test_get_returns_the_declarations_and_type_as_read_from_core_with_sources(served):
    ids = corpus(served)
    rows = served.run('get', NamedNode(_doc(ids['A'])))
    _every_row_carries_category_and_source(rows)
    found = {(r['predicate'], r['object']) for r in rows if r['direction'] == 'from'}
    assert (AIG + 'documentIdentifier', 'FEATURE-A') in found
    assert (AIG + 'title', 'Feature A') in found
    assert (AIG + 'targetVersion', '7.0') in found
    # Its type, as Memory read it from Core: the row's concept, named.
    typed = [r for r in rows if r['predicate'] == 'http://purl.org/dc/terms/type']
    assert {r['objectLabel'] for r in typed} == {'Feature Specification'}
    assert {r['coreRecord'] for r in typed} == {'artifact.document_type'}
    assert {r['artifact'] for r in typed} == {ids['A']}
    assert (('http://www.w3.org/1999/02/22-rdf-syntax-ns#type', AIG + 'SpecificationDocument') in found)
    # A declaration's source resolves to the header line that declares it.
    identifier = next(r for r in rows if r['predicate'] == AIG + 'documentIdentifier' and 'inferredBy' not in r)
    assert identifier['artifact'] == ids['A'] and identifier['lineStart'] == identifier['lineEnd']
    assert 'FEATURE-A' in _line_text(ids['A'], identifier['lineStart'])
    # An inferred statement carries its rule and its premises' sources.
    inferred = [r for r in rows if r.get('inferredBy')]
    assert any(r['predicate'] == 'http://purl.org/dc/terms/identifier' for r in inferred)
    assert all(r['artifact'] == ids['A'] for r in inferred if 'artifact' in r)


def test_get_returns_supersession_links_from_it_and_to_it(served):
    ids = corpus(served)
    link = served.core.supersede(ids['B'], ids['A'])      # B supersedes A
    served.settle()
    on_a = served.run('get', NamedNode(_doc(ids['A'])))
    to_a = [r for r in on_a if r['direction'] == 'to']
    assert {(r['subject'], r['predicate'], r['object']) for r in to_a} == {
        (_doc(ids['B']), AIG + 'supersedes', _doc(ids['A']))}
    assert {r['coreRecord'] for r in to_a} == {f'artifact_supersession:{link}'}
    # A is superseded by B: the inverse the profile infers, from B's link.
    by = [r for r in on_a if r['direction'] == 'from' and r['predicate'] == AIG + 'supersededBy']
    assert {r['object'] for r in by} == {_doc(ids['B'])} and all(r['inferredBy'] for r in by)
    assert {r['coreRecord'] for r in by} == {f'artifact_supersession:{link}'}
    on_b = served.run('get', 'FEATURE-B')
    assert any(r['direction'] == 'from' and r['predicate'] == AIG + 'supersedes' and r['object'] == _doc(ids['A'])
               for r in on_b)


def test_get_resolves_an_identity_or_a_document_identifier(served):
    ids = corpus(served)
    by_identity = served.run('get', 'FEATURE-A#REQ-01')
    assert {r['node'] for r in by_identity} == {_ent(ids['A'], 'REQ-01')}
    assert ('urn:vertair:ontology:title', 'Gateway routing') in {(r['predicate'], r['object']) for r in by_identity}
    assert {r['ambiguous'] for r in by_identity} == {'false'}
    by_identifier = served.run('get', 'FEATURE-B')
    assert {r['node'] for r in by_identifier} == {_doc(ids['B'])}
    assert served.run('get', 'NO-SUCH-DOC') == []


def test_an_identifier_two_artifacts_declare_resolves_to_both_marked_ambiguous(served):
    ids = corpus(served)
    text = '# Twin\n\n| Field | Value |\n| --- | --- |\n| Document ID | TWIN-1 |\n\n## REQ-01 — One\n'
    first, second = served.document(text), served.document(text)
    served.settle()
    rows = served.run('get', 'TWIN-1')
    assert {r['node'] for r in rows} == {_doc(first), _doc(second)}
    assert {r['ambiguous'] for r in rows} == {'true'}
    sections = served.run('get', 'TWIN-1#REQ-01')
    assert {r['node'] for r in sections} == {_ent(first, 'REQ-01'), _ent(second, 'REQ-01')}
    assert {r['ambiguous'] for r in sections} == {'true'}
    assert {r['ambiguous'] for r in served.run('get', 'FEATURE-A')} == {'false'}
    assert ids


# --- children ---------------------------------------------------------------------------

def test_children_are_exactly_the_entities_directly_under_it(served):
    ids = corpus(served)
    of_document = served.run('children', 'FEATURE-A')
    assert {r['child'] for r in of_document} == {_ent(ids['A'], 'REQ-01'), _ent(ids['A'], 'REQ-02')}
    of_requirement = served.run('children', 'FEATURE-A#REQ-01')
    assert [r['localIdentifier'] for r in of_requirement] == ['GOAL-01', 'REQ-03']     # in line order
    _every_row_carries_category_and_source(of_requirement)
    for row in of_requirement:
        assert row['artifact'] == ids['A'] and row['lineStart'] == row['line']
        assert row['localIdentifier'] in _line_text(ids['A'], row['lineStart'])
    assert served.run('children', 'FEATURE-A#REQ-03') == []


# --- cites and cited-by -------------------------------------------------------------------

def test_cites_returns_relations_from_it_and_everything_under_it(served):
    ids = corpus(served)
    of_requirement = served.run('cites', 'FEATURE-A#REQ-01')
    assert {(r['from'], r['to']) for r in of_requirement} == {(_ent(ids['A'], 'REQ-03'), _ent(ids['B'], 'REQ-05'))}
    of_document = served.run('cites', 'FEATURE-A')
    assert {(r['fromIdentity'], r['toIdentity']) for r in of_document} == {
        ('FEATURE-A#REQ-03', 'FEATURE-B#REQ-05'), ('FEATURE-A#REQ-02', 'FEATURE-A#REQ-01')}
    _every_row_carries_category_and_source(of_document)


def test_cited_by_returns_both_citing_entities_with_sources_that_resolve(served):
    """REQ-07's and REQ-05's checks: cited-by on a cited requirement returns
    both citing entities with their sources, and every row's category and
    source reference are present and the reference resolves (AC-06 through
    this interface)."""
    ids = corpus(served)
    rows = served.run('cited-by', 'FEATURE-A#REQ-01')
    assert {(r['fromIdentity'], r['toIdentity']) for r in rows} == {
        ('FEATURE-B#REQ-05', 'FEATURE-A#REQ-01'),    # cites it
        ('FEATURE-A#REQ-02', 'FEATURE-A#REQ-01'),    # cites it, from outside it
        ('FEATURE-C#GOAL-02', 'FEATURE-A#GOAL-01'),  # cites what is under it
    }
    _every_row_carries_category_and_source(rows)
    for row in rows:
        identity = row['toIdentity']
        line = _line_text(row['artifact'], row['lineStart'])
        assert row['lineStart'] == row['lineEnd'] and f'See {identity}' in line, (row, line)
        assert row['from'].startswith(_doc(row['artifact']) + '#')
    # From outside the document: A's own citation of its REQ-01 is not.
    of_document = served.run('cited-by', 'FEATURE-A')
    assert {r['fromIdentity'] for r in of_document} == {'FEATURE-B#REQ-05', 'FEATURE-C#GOAL-02'}
    assert ids


# --- shares-sources -------------------------------------------------------------------------

def test_shares_sources_ranks_the_entities_outside_it_by_shared_paths(served):
    ids = corpus(served)
    rows = served.run('shares-sources', 'FEATURE-A#REQ-01')
    ranked = []
    for row in rows:
        if not ranked or ranked[-1][0] != row['otherIdentity']:
            ranked.append((row['otherIdentity'], int(row['shared']), set()))
        ranked[-1][2].add(row['path'])
    assert [(name, shared) for name, shared, _ in ranked] == [('FEATURE-C#REQ-07', 3), ('FEATURE-B#REQ-05', 2)]
    assert ranked[1][2] == {'services/core/gateway/routes.py', 'services/core/gateway/auth.py'}
    _every_row_carries_category_and_source(rows)
    for row in rows:
        assert row['path'] in _line_text(row['artifact'], row['lineStart'])
    # GOAL-01, under REQ-01, is not a candidate; nor is an entity sharing one path.
    assert served.run('shares-sources', 'FEATURE-A#GOAL-01') == []
    assert ids


# --- check and untyped ------------------------------------------------------------------------

def test_check_returns_every_diagnostic_by_level_with_its_source(served):
    ids = corpus(served)
    rows = served.run('check')
    assert [(r['code'], r['level'].rsplit('#', 1)[1]) for r in rows] == [
        ('duplicate-id', 'Violation'), ('unresolved-reference', 'Warning')]
    _every_row_carries_category_and_source(rows)
    for row, artifact, local in ((rows[0], ids['C'], 'GOAL-02'), (rows[1], ids['A'], 'REQ-02')):
        assert row['about'] == _ent(artifact, local) and row['localIdentifier'] == local
        assert row['artifact'] == artifact and 'Diagnostic:' in _line_text(artifact, row['lineStart'])


def test_check_includes_document_declarations_duplicate_identifier_diagnostic(served):
    corpus(served)
    text = '# Twin\n\n| Field | Value |\n| --- | --- |\n| Document ID | TWIN-2 |\n'
    first, second = served.document(text), served.document(text)
    served.settle()
    rows = served.run('check')
    assert [(r['code'], r['level'].rsplit('#', 1)[1]) for r in rows] == [
        ('duplicate-document-id', 'Violation'), ('duplicate-document-id', 'Violation'),
        ('duplicate-id', 'Violation'), ('unresolved-reference', 'Warning')]
    duplicate = [r for r in rows if r['code'] == 'duplicate-document-id']
    assert {r['artifact'] for r in duplicate} == {first, second}      # one row per source reference
    assert first in duplicate[0]['message'] and second in duplicate[0]['message']


def test_untyped_returns_the_count_as_memory_last_read_core(served):
    corpus(served)
    served.core.upload(None)
    served.core.upload(None)
    served.settle()
    rows = served.run('untyped')
    assert len(rows) == 1
    assert rows[0]['count'] == '2' and rows[0]['coreRecord'] == 'artifact library' and rows[0]['artifact'] == ''
    _every_row_carries_category_and_source(rows)


# --- REQ-05 over everything served ------------------------------------------------------------

def test_every_served_statement_graph_carries_its_category_and_a_source_reference(served):
    corpus(served)
    served.core.supersede(served.core.upload('Build Brief'), served.core.upload(None))
    served.settle()
    prefix = 'PREFIX aig: <urn:vertair:ontology:>\n'
    graphs = served.sparql(prefix + 'SELECT (COUNT(DISTINCT ?g) AS ?n) WHERE { GRAPH ?g { ?s ?p ?o } '
                                    'FILTER(STRSTARTS(STR(?g), "urn:vertair:semantics:graph:")) }').rows()
    assert int(graphs[0]['n']) > 20
    for missing in ('?g aig:category aig:DerivedFact', '?g aig:sourceReference ?r'):
        rows = served.sparql(prefix + 'SELECT DISTINCT ?g WHERE { GRAPH ?g { ?s ?p ?o } '
                                      'FILTER(STRSTARTS(STR(?g), "urn:vertair:semantics:graph:")) '
                                      f'FILTER NOT EXISTS {{ {missing} }} }}').rows()
        assert rows == [], missing


def test_a_documented_query_without_its_parameter_is_still_sparql():
    from pyoxigraph import Store
    for name in DOCUMENTED:
        list(Store().query(documented(name), use_default_graph_as_union=True))
