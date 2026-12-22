"""Ontology Profile REQ-09 (OWL 2 RL without equality, premises' source
references) and REQ-10 (Dublin Core through the profile's mappings).

The acceptance checks run through the driver over extraction records: B
cites A and C cites B under a test profile declaring ``citedBy`` the inverse
of ``cites``, then one declaring ``cites`` transitive; every inferred
statement carries its premises' source references; two documents declaring
one identifier stay two, with no ``owl:sameAs``. The rule set itself is
checked on constructed statements.
"""

from itertools import combinations

import pytest
from pyoxigraph import BlankNode, Literal, NamedNode, Triple

from semantics import profile
from semantics.inference import materialize
from semantics.vocabulary import AIG, OWL, RDF_TYPE
from tests.semantics_support import (AIG_CITES, AIG_IDENTIFIER, BASE, PREFIXES, RECOGNITION, close, dataset,
                                     doc_iri, document,
                                     has, later, make_registry, new_id, open_semantics, record, select, sources_of,
                                     write_profile)

CITED_BY = NamedNode(AIG + 'citedBy')
DCTERMS = 'http://purl.org/dc/terms/'
SAME_AS = NamedNode(OWL + 'sameAs')


def _chain(tmp_path, extra):
    """B cites A and C cites B, derived under BASE plus ``extra``."""
    a, b, c = new_id(), new_id(), new_id()
    record(a, document('A-ID', 'Doc A'))
    record(b, document('B-ID', 'Doc B', cites=['A-ID']))
    record(c, document('C-ID', 'Doc C', cites=['B-ID']))
    semantics = open_semantics(tmp_path / 'store', write_profile(tmp_path / 'p', base=BASE + extra),
                               make_registry())
    return semantics, a, b, c


# --- REQ-09's acceptance --------------------------------------------------------

@pytest.mark.django_db
def test_an_inverse_is_inferred_with_its_premises_source_references(tmp_path):
    semantics, a, b, c = _chain(tmp_path, 'aig:citedBy owl:inverseOf aig:cites .\n')
    store = semantics.store
    assert has(store, doc_iri(a), CITED_BY, doc_iri(b))
    assert has(store, doc_iri(b), CITED_BY, doc_iri(c))
    # B's citation is on line 7 of B's extracted text; the inferred
    # statement carries that reference, and its rule and premise.
    assert sources_of(store, doc_iri(a), CITED_BY, doc_iri(b)) == {(b, 7)}
    rows = select(store, f'''
        PREFIX aig: <urn:vertair:ontology:>
        PREFIX rdf: <http://www.w3.org/1999/02/22-rdf-syntax-ns#>
        SELECT ?rule ?s ?p ?o ?category WHERE {{
          GRAPH ?g {{ {doc_iri(a)} aig:citedBy {doc_iri(b)} }}
          ?g aig:inferredBy ?rule ; aig:category ?category ; aig:premise ?n .
          ?n rdf:subject ?s ; rdf:predicate ?p ; rdf:object ?o .
        }}''')
    assert rows == [{'rule': 'prp-inv2', 's': doc_iri(b).value, 'p': AIG_CITES.value, 'o': doc_iri(a).value,
                     'category': AIG + 'DerivedFact'}]


@pytest.mark.django_db
def test_a_transitive_citation_is_inferred_with_both_premises_references(tmp_path):
    semantics, a, b, c = _chain(tmp_path, 'aig:cites a owl:TransitiveProperty .\n')
    assert has(semantics.store, doc_iri(c), AIG_CITES, doc_iri(a))
    assert sources_of(semantics.store, doc_iri(c), AIG_CITES, doc_iri(a)) == {(c, 7), (b, 7)}


@pytest.mark.django_db
def test_two_documents_declaring_one_identifier_stay_two_and_nothing_is_the_same_as_anything(tmp_path):
    first, second = new_id(), new_id()
    record(first, document('SAME-ID', 'One'))
    record(second, document('SAME-ID', 'Two'))
    semantics = open_semantics(tmp_path / 'store', profile.BUILT_IN, make_registry())
    store = semantics.store
    assert not any(q.predicate == SAME_AS or q.object == SAME_AS for q in store)
    rows = select(store, '''
        PREFIX dcterms: <http://purl.org/dc/terms/>
        SELECT DISTINCT ?doc WHERE { ?doc dcterms:identifier "SAME-ID" }''')
    assert sorted(r['doc'] for r in rows) == sorted([doc_iri(first).value, doc_iri(second).value])


@pytest.mark.django_db
def test_a_statement_entailed_two_ways_keeps_both_justifications_through_increments_and_rebuilds(tmp_path):
    extra = 'aig:Document rdfs:subClassOf aig:Entity .\naig:cites rdfs:domain aig:Entity .\n'
    a, b = new_id(), new_id()
    record(a, document('A-ID', 'Doc A'))
    semantics = open_semantics(tmp_path / 'store', write_profile(tmp_path / 'p', base=BASE + extra),
                               make_registry())
    record(b, document('B-ID', 'Doc B', cites=['A-ID']))
    semantics.step()
    query = f'''
        PREFIX aig: <urn:vertair:ontology:>
        SELECT ?rule WHERE {{ GRAPH ?g {{ {doc_iri(b)} a aig:Entity }} ?g aig:inferredBy ?rule }} ORDER BY ?rule'''
    assert [r['rule'] for r in select(semantics.store, query)] == ['cax-sco', 'prp-dom']
    assert sources_of(semantics.store, doc_iri(b), RDF_TYPE, NamedNode(AIG + 'Entity')) == {(b, 1), (b, 7)}
    incremental = dataset(semantics.store)
    semantics.rebuild()
    assert dataset(semantics.store) == incremental


@pytest.mark.django_db
def test_an_inference_through_a_class_expression_lists_the_stored_premises_only(tmp_path):
    extra = ('aig:Citing a owl:Class .\n'
             '[ owl:onProperty aig:cites ; owl:someValuesFrom aig:Document ] rdfs:subClassOf aig:Citing .\n')
    semantics, a, b, c = _chain(tmp_path, extra)
    rows = select(semantics.store, f'''
        PREFIX aig: <urn:vertair:ontology:>
        PREFIX rdf: <http://www.w3.org/1999/02/22-rdf-syntax-ns#>
        SELECT ?rule ?p WHERE {{ GRAPH ?g {{ {doc_iri(b)} a aig:Citing }}
          ?g aig:inferredBy ?rule ; aig:premise ?n . ?n rdf:predicate ?p }} ORDER BY ?p''')
    assert rows == [{'rule': 'cax-sco via cls-svf1', 'p': RDF_TYPE.value},
                    {'rule': 'cax-sco via cls-svf1', 'p': AIG_CITES.value}]
    # The intermediate statement about the profile's blank class expression
    # is never stored.
    assert not any(isinstance(term, BlankNode) for q in semantics.store for term in (q.subject, q.object))


@pytest.mark.django_db
def test_every_premise_set_through_blank_class_expressions_is_kept_past_256(tmp_path):
    # B cites twelve documents. Each of three blank restrictions holds for B
    # through any one citation, so B is in the blank intersection, and thus
    # aig:CitesThree, through every non-empty set of at most three cited
    # documents: 12 + 66 + 220 = 298 premise sets, more than 256. Each is
    # stored with its own source references (I-35).
    extra = ('aig:CitesThree a owl:Class .\n'
             '[ owl:intersectionOf ( [ owl:onProperty aig:cites ; owl:someValuesFrom aig:Document ]\n'
             '                       [ owl:onProperty aig:cites ; owl:someValuesFrom aig:Document ]\n'
             '                       [ owl:onProperty aig:cites ; owl:someValuesFrom aig:Document ] ) ]\n'
             '    rdfs:subClassOf aig:CitesThree .\n')
    cited = [new_id() for _ in range(12)]
    for n, artifact in enumerate(cited):
        record(artifact, document(f'A{n}-ID', f'Doc A{n}'))
    b = new_id()
    record(b, document('B-ID', 'Doc B', cites=[f'A{n}-ID' for n in range(12)]))
    semantics = open_semantics(tmp_path / 'store', write_profile(tmp_path / 'p', base=BASE + extra),
                               make_registry())
    store = semantics.store
    cites_three = NamedNode(AIG + 'CitesThree')
    references = [frozenset(sources_of(store, doc_iri(b), AIG_CITES, doc_iri(a))
                            | sources_of(store, doc_iri(a), RDF_TYPE, NamedNode(AIG + 'Document'))) for a in cited]
    assert all(len(r) == 2 for r in references)
    expected = {frozenset().union(*chosen) for size in (1, 2, 3) for chosen in combinations(references, size)}
    assert len(expected) == 298
    rows = select(store, f'''
        PREFIX aig: <urn:vertair:ontology:>
        SELECT ?g ?artifact ?line WHERE {{
          GRAPH ?g {{ {doc_iri(b)} a {cites_three} }}
          ?g aig:inferredBy ?rule ; aig:sourceReference ?r .
          ?r aig:artifactId ?artifact .
          OPTIONAL {{ ?r aig:lineStart ?line }}
        }}''')
    by_graph = {}
    for row in rows:
        by_graph.setdefault(row['g'], set()).add((row['artifact'], int(row['line']) if row['line'] else None))
    assert {frozenset(refs) for refs in by_graph.values()} == expected


@pytest.mark.django_db
def test_inferred_statements_follow_their_premises_when_a_document_changes(tmp_path):
    semantics, a, b, c = _chain(tmp_path, 'aig:citedBy owl:inverseOf aig:cites .\n')
    record(b, document('B-ID', 'Doc B'), updated_at=later())
    semantics.step()
    assert not has(semantics.store, doc_iri(a), CITED_BY, doc_iri(b))
    assert has(semantics.store, doc_iri(b), CITED_BY, doc_iri(c))
    close(semantics)


# --- REQ-10's acceptance: Dublin Core through the shipped profile's mappings ----

SUPERSEDES = NamedNode(AIG + 'supersedes')


@pytest.mark.django_db
def test_dublin_core_queries_return_the_derived_relations_with_the_same_sources(tmp_path):
    from tests.semantics_support import CitationResolver, HeaderDeriver
    from semantics.derivation import Derivation, Registry, Statement

    class Supersession:
        """Stands in for Core's supersession links: B supersedes C."""
        name = 'test-supersession'

        def resolve(self, view, profile):
            out = Derivation()
            for st in view.statements(AIG_IDENTIFIER):
                if st.object.value == 'B-ID':
                    out.statements.append(Statement(st.subject, SUPERSEDES, doc_iri(c), st.source))
            return out

    a, b, c = new_id(), new_id(), new_id()
    record(a, document('A-ID', 'Doc A'))
    record(b, document('B-ID', 'Doc B', cites=['A-ID']))
    record(c, document('C-ID', 'Doc C'))
    registry = Registry()
    registry.register_document_deriver(HeaderDeriver())
    registry.register_resolver(CitationResolver())
    registry.register_resolver(Supersession())
    store = open_semantics(tmp_path / 'store', profile.BUILT_IN, registry).store

    dublin_core = select(store, '''
        PREFIX dcterms: <http://purl.org/dc/terms/>
        SELECT ?s ?p ?o WHERE { VALUES ?p { dcterms:references dcterms:replaces } ?s ?p ?o }''')
    assert sorted((r['s'], r['p'], r['o']) for r in dublin_core) == sorted([
        (doc_iri(b).value, DCTERMS + 'references', doc_iri(a).value),
        (doc_iri(b).value, DCTERMS + 'replaces', doc_iri(c).value)])
    assert sources_of(store, doc_iri(b), NamedNode(DCTERMS + 'references'), doc_iri(a)) == \
        sources_of(store, doc_iri(b), AIG_CITES, doc_iri(a)) == {(b, 7)}
    assert sources_of(store, doc_iri(b), NamedNode(DCTERMS + 'replaces'), doc_iri(c)) == \
        sources_of(store, doc_iri(b), SUPERSEDES, doc_iri(c))

    def pairs(predicate):
        return {(r['s'], r['o']) for r in select(store, f'SELECT ?s ?o WHERE {{ ?s <{predicate}> ?o }}')}

    assert pairs(DCTERMS + 'references') == pairs(AIG_CITES.value) == {(doc_iri(b).value, doc_iri(a).value)}
    # The reverse supersession link is inferred (Document Declarations REQ-04).
    assert has(store, doc_iri(c), NamedNode(AIG + 'supersededBy'), doc_iri(b))
    # Each declaration has its Dublin Core statement beside it.
    assert has(store, doc_iri(a), NamedNode(DCTERMS + 'identifier'), Literal('A-ID'))
    assert has(store, doc_iri(a), NamedNode(DCTERMS + 'title'), Literal('Doc A'))


# --- The rule set, on constructed statements ----------------------------------

def _x(name):
    return NamedNode('urn:x:' + name)


def _rules(tmp_path, body):
    return profile.load(write_profile(tmp_path / 'p', o=PREFIXES + '@prefix x: <urn:x:> .\n' + body)).rules


def _conclusions(tmp_path, body, *triples):
    asserted = [Triple(*t) for t in triples]
    inferred, clashes = materialize(_rules(tmp_path, body), asserted)
    # An asserted statement's own justifications (A ≡ B gives i:A back from
    # i:B) are kept too; the new conclusions are what each case checks.
    return ({(i.triple, i.rule) for i in inferred if i.triple not in asserted}, {c.rule for c in clashes},
            inferred)


@pytest.mark.parametrize('body, asserted, expected', [
    ('x:A rdfs:subClassOf x:B . x:B rdfs:subClassOf x:C .', [(_x('i'), RDF_TYPE, _x('A'))],
     {(_x('i'), RDF_TYPE, _x('B'), 'cax-sco'), (_x('i'), RDF_TYPE, _x('C'), 'cax-sco')}),
    ('x:A owl:equivalentClass x:B .', [(_x('i'), RDF_TYPE, _x('A'))], {(_x('i'), RDF_TYPE, _x('B'), 'cax-eqc1')}),
    ('x:p rdfs:subPropertyOf x:q .', [(_x('i'), _x('p'), _x('j'))], {(_x('i'), _x('q'), _x('j'), 'prp-spo1')}),
    ('x:p owl:equivalentProperty x:q .', [(_x('i'), _x('p'), _x('j'))], {(_x('i'), _x('q'), _x('j'), 'prp-eqp1')}),
    ('x:p rdfs:domain x:D ; rdfs:range x:R .', [(_x('i'), _x('p'), _x('j'))],
     {(_x('i'), RDF_TYPE, _x('D'), 'prp-dom'), (_x('j'), RDF_TYPE, _x('R'), 'prp-rng')}),
    ('x:p a owl:SymmetricProperty .', [(_x('i'), _x('p'), _x('j'))], {(_x('j'), _x('p'), _x('i'), 'prp-symp')}),
    ('x:g owl:propertyChainAxiom ( x:p x:p ) .', [(_x('i'), _x('p'), _x('j')), (_x('j'), _x('p'), _x('k'))],
     {(_x('i'), _x('g'), _x('k'), 'prp-spo2')}),
    ('x:I owl:intersectionOf ( x:A x:B ) .', [(_x('i'), RDF_TYPE, _x('A')), (_x('i'), RDF_TYPE, _x('B'))],
     {(_x('i'), RDF_TYPE, _x('I'), 'cls-int1')}),
    ('x:I owl:intersectionOf ( x:A x:B ) .', [(_x('i'), RDF_TYPE, _x('I'))],
     {(_x('i'), RDF_TYPE, _x('A'), 'cls-int2'), (_x('i'), RDF_TYPE, _x('B'), 'cls-int2')}),
    ('[ owl:unionOf ( x:A x:B ) ] rdfs:subClassOf x:U .', [(_x('i'), RDF_TYPE, _x('B'))],
     {(_x('i'), RDF_TYPE, _x('U'), 'cax-sco via cls-uni')}),
    ('x:C rdfs:subClassOf [ owl:onProperty x:p ; owl:allValuesFrom x:D ] .',
     [(_x('i'), RDF_TYPE, _x('C')), (_x('i'), _x('p'), _x('j'))],
     {(_x('j'), RDF_TYPE, _x('D'), 'cls-avf via cax-sco')}),
    ('x:C owl:equivalentClass [ owl:onProperty x:p ; owl:hasValue x:v ] .', [(_x('i'), _x('p'), _x('v'))],
     {(_x('i'), RDF_TYPE, _x('C'), 'cax-eqc1 via cls-hv2')}),
    ('x:C owl:equivalentClass [ owl:onProperty x:p ; owl:hasValue x:v ] .', [(_x('i'), RDF_TYPE, _x('C'))],
     {(_x('i'), _x('p'), _x('v'), 'cls-hv1 via cax-eqc1')}),
    ('[ owl:onProperty x:p ; owl:someValuesFrom owl:Thing ] rdfs:subClassOf x:C .', [(_x('i'), _x('p'), _x('j'))],
     {(_x('i'), RDF_TYPE, _x('C'), 'cax-sco via cls-svf2')}),
    ('[ owl:oneOf ( x:i x:j ) ] rdfs:subClassOf x:C .', [],
     {(_x('i'), RDF_TYPE, _x('C'), 'cax-sco via cls-oo'), (_x('j'), RDF_TYPE, _x('C'), 'cax-sco via cls-oo')}),
])
def test_each_owl_2_rl_rule_concludes_what_it_entails(tmp_path, body, asserted, expected):
    found, clashes, _ = _conclusions(tmp_path, body, *asserted)
    assert {(t.subject, t.predicate, t.object, rule) for t, rule in found} == expected
    assert clashes == set()


@pytest.mark.parametrize('body, asserted, rule', [
    ('x:A owl:disjointWith x:B .', [(_x('i'), RDF_TYPE, _x('A')), (_x('i'), RDF_TYPE, _x('B'))], 'cax-dw'),
    ('[ a owl:AllDisjointClasses ; owl:members ( x:A x:B x:C ) ] .',
     [(_x('i'), RDF_TYPE, _x('C')), (_x('i'), RDF_TYPE, _x('A'))], 'cax-adc'),
    ('x:A rdfs:subClassOf [ owl:complementOf x:B ] .', [(_x('i'), RDF_TYPE, _x('A')), (_x('i'), RDF_TYPE, _x('B'))],
     'cls-com via cax-sco'),
    ('x:p a owl:IrreflexiveProperty .', [(_x('i'), _x('p'), _x('i'))], 'prp-irp'),
    ('x:p a owl:AsymmetricProperty .', [(_x('i'), _x('p'), _x('j')), (_x('j'), _x('p'), _x('i'))], 'prp-asyp'),
    ('x:p owl:propertyDisjointWith x:q .', [(_x('i'), _x('p'), _x('j')), (_x('i'), _x('q'), _x('j'))], 'prp-pdw'),
    ('x:C rdfs:subClassOf [ owl:onProperty x:p ; owl:maxCardinality 0 ] .',
     [(_x('i'), RDF_TYPE, _x('C')), (_x('i'), _x('p'), _x('j'))], 'cls-maxc1 via cax-sco'),
    ('x:C rdfs:subClassOf owl:Nothing .', [(_x('i'), RDF_TYPE, _x('C'))], 'cls-nothing2'),
])
def test_an_inconsistency_is_found_not_concluded(tmp_path, body, asserted, rule):
    _, clashes, _ = _conclusions(tmp_path, body, *asserted)
    assert clashes == {rule}


def test_no_equality_rule_ever_fires(tmp_path):
    # The constructs equality's rules read are refused at load; with the
    # premises equality would need present, nothing concludes owl:sameAs.
    found, clashes, _ = _conclusions(tmp_path, 'x:p a owl:ObjectProperty .',
                                     (_x('a'), _x('p'), _x('v')), (_x('b'), _x('p'), _x('v')))
    assert found == set() and clashes == set()


def test_every_justification_is_kept_whatever_order_the_statements_arrive_in(tmp_path):
    rules = _rules(tmp_path, 'x:p a owl:TransitiveProperty .')
    chain = [Triple(_x('a'), _x('p'), _x('b')), Triple(_x('b'), _x('p'), _x('c')), Triple(_x('c'), _x('p'), _x('d')),
             Triple(_x('a'), _x('p'), _x('d'))]
    first, _ = materialize(rules, chain)
    second, _ = materialize(rules, list(reversed(chain)))
    assert first == second
    ad = [i for i in first if i.triple == Triple(_x('a'), _x('p'), _x('d'))]
    # a→d by a→b,b→d and by a→c,c→d: two premise sets, both kept.
    assert {tuple(str(p.object) for p in i.premises) for i in ad} == {('<urn:x:b>', '<urn:x:d>'),
                                                                      ('<urn:x:c>', '<urn:x:d>')}


def test_a_literal_is_never_made_a_subject(tmp_path):
    found, _, _ = _conclusions(tmp_path, 'x:p owl:inverseOf x:q . x:p a owl:SymmetricProperty . x:p rdfs:range x:R .',
                               (_x('i'), _x('p'), Literal('text')))
    assert found == set()


def test_rules_are_compiled_only_from_the_profile(tmp_path):
    rules = _rules(tmp_path, RECOGNITION)
    assert not rules.superclasses and not rules.superproperties
