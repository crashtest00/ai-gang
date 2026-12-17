"""Ontology Profile REQ-01, REQ-02, REQ-03 and REQ-10: loading the built-in
profile whole or not at all, the recognition vocabulary, AI Gang's profile,
and its standard-vocabulary mappings with no network fetch.

REQ-01's acceptance: three test profiles are refused with file, line and
reason (the second pointed to SHACL), nothing is derived from any of them,
and AI Gang's profile loads. They go through ``driver.open_store``, which
``run_semantics`` and ``rebuild_semantics`` call.
"""

import re
import socket

import pytest
from pyoxigraph import NamedNode

from semantics import driver, profile, turtle
from semantics.vocabulary import AIG, OWL
from tests.semantics_support import PREFIXES, RECOGNITION, document, make_registry, new_id, record, \
    write_profile

DCTERMS = 'http://purl.org/dc/terms/'
SKOS = 'http://www.w3.org/2004/02/skos/core#'


def _refused(directory) -> list:
    with pytest.raises(profile.ProfileRefused) as caught:
        profile.load(directory)
    return caught.value.problems


# --- REQ-01: the three refused profiles of the acceptance ----------------------

SYNTAX_ERROR = PREFIXES + '''
aig:Document a owl:Class .

aig:cites a owl:ObjectProperty ;
    rdfs:label "cites" ;
    rdfs:comment "never closed .
aig:PRD a owl:Class .
'''

SOME_VALUES_SUPERCLASS = PREFIXES + '''
aig:Goal a owl:Class .
aig:hasGoal a owl:ObjectProperty .

aig:PRD rdfs:subClassOf [ owl:onProperty aig:hasGoal ;
                          owl:someValuesFrom aig:Goal ] .
'''

INVERSE_FUNCTIONAL = PREFIXES + '''
aig:Document a owl:Class .

aig:documentIdentifier a owl:DatatypeProperty ,
        owl:InverseFunctionalProperty .
'''


def test_a_turtle_syntax_error_is_refused_with_its_file_line_and_reason(tmp_path):
    problems = _refused(write_profile(tmp_path / 'p', ontology=SYNTAX_ERROR))
    assert len(problems) == 1
    p = problems[0]
    assert (p.file, p.line, p.construct) == ('ontology.ttl', 14, 'Turtle syntax')
    assert 'does not parse' in p.reason and 'string' in p.reason
    assert str(p).startswith('ontology.ttl:14: Turtle syntax')


def test_some_values_from_on_the_superclass_side_is_refused_and_pointed_to_shacl(tmp_path):
    # Written without `a owl:Restriction`: recognized by owl:onProperty (I-25).
    problems = _refused(write_profile(tmp_path / 'p', ontology=SOME_VALUES_SUPERCLASS))
    assert len(problems) == 1
    p = problems[0]
    assert (p.file, p.line) == ('ontology.ttl', 14)
    assert p.construct == 'owl:someValuesFrom on the superclass side'
    assert 'outside OWL 2 RL' in p.reason
    assert '"must have"' in p.reason and 'SHACL' in p.reason


def test_an_inverse_functional_property_is_refused_as_an_equality_construct(tmp_path):
    problems = _refused(write_profile(tmp_path / 'p', ontology=INVERSE_FUNCTIONAL))
    assert len(problems) == 1
    p = problems[0]
    assert (p.file, p.line, p.construct) == ('ontology.ttl', 13, 'owl:InverseFunctionalProperty')
    assert 'equality construct' in p.reason and 'REQ-09' in p.reason and 'owl:sameAs' in p.reason


@pytest.mark.django_db
@pytest.mark.parametrize('text', [SYNTAX_ERROR, SOME_VALUES_SUPERCLASS, INVERSE_FUNCTIONAL])
def test_nothing_is_derived_from_a_refused_profile(tmp_path, text):
    record(new_id(), document('A-ID', 'Doc A', '7.0'))
    directory = write_profile(tmp_path / 'p', ontology=text, recognition=PREFIXES + RECOGNITION)
    store_path = tmp_path / 'store'
    with pytest.raises(profile.ProfileRefused):
        driver.open_store(store_path, directory, make_registry())
    # The store was never opened, let alone written.
    assert not store_path.exists()


def test_ai_gangs_profile_loads_without_refusal():
    loaded = profile.load(profile.BUILT_IN)
    assert loaded.files == ('ontology.ttl', 'recognition.ttl', 'shapes.ttl', 'standard-terms.ttl')
    assert loaded.has_shapes
    assert len(loaded.digest) == 64


# --- REQ-01: the rest of the subset, and the report's form ---------------------

@pytest.mark.parametrize('body, construct, reason', [
    ('aig:a owl:sameAs aig:b .', 'owl:sameAs', 'equality construct'),
    ('aig:p a owl:FunctionalProperty .', 'owl:FunctionalProperty', 'SHACL'),
    ('aig:C owl:hasKey ( aig:p ) .', 'owl:hasKey', 'equality construct'),
    ('aig:C rdfs:subClassOf [ owl:onProperty aig:p ; owl:maxCardinality 1 ] .', 'owl:maxCardinality 1', 'SHACL'),
    ('aig:C rdfs:subClassOf [ owl:onProperty aig:p ; owl:maxQualifiedCardinality 1 ; owl:onClass aig:D ] .',
     'owl:maxQualifiedCardinality 1', 'equality construct'),
    ('aig:C rdfs:subClassOf [ owl:onProperty aig:p ; owl:maxCardinality 3 ] .', 'owl:maxCardinality 3',
     '"at most"'),
    ('aig:C rdfs:subClassOf [ owl:onProperty aig:p ; owl:minCardinality 1 ] .', 'owl:minCardinality', '"must have"'),
    ('aig:C rdfs:subClassOf [ owl:onProperty aig:p ; owl:cardinality 1 ] .', 'owl:cardinality', 'SHACL'),
    ('aig:p a owl:ReflexiveProperty .', 'owl:ReflexiveProperty', 'outside OWL 2 RL'),
    ('aig:C owl:disjointUnionOf ( aig:D aig:E ) .', 'owl:disjointUnionOf', 'outside OWL 2 RL'),
    ('[ owl:onProperty aig:p ; owl:allValuesFrom aig:D ] rdfs:subClassOf aig:C .',
     'owl:allValuesFrom on the subclass side', 'superclass side'),
    ('aig:C rdfs:subClassOf [ owl:unionOf ( aig:D aig:E ) ] .', 'owl:unionOf on the superclass side',
     'subclass side'),
    ('[ owl:complementOf aig:D ] rdfs:subClassOf aig:C .', 'owl:complementOf on the subclass side',
     'superclass side'),
    ('aig:C owl:equivalentClass [ owl:onProperty aig:p ; owl:someValuesFrom aig:D ] .',
     'owl:someValuesFrom in an equivalence', 'SHACL'),
    ('aig:p rdfs:range [ a owl:Restriction ; owl:onProperty aig:q ; owl:someValuesFrom aig:D ] .',
     'owl:someValuesFrom on the superclass side', 'SHACL'),
    ('owl:Thing rdfs:subClassOf aig:C .', 'owl:Thing', 'subclass side'),
])
def test_each_construct_outside_owl_2_rl_or_using_equality_is_refused(tmp_path, body, construct, reason):
    problems = _refused(write_profile(tmp_path / 'p', ontology=PREFIXES + '\n' + body + '\n'))
    assert [p.construct for p in problems] == [construct]
    assert problems[0].line == 10 and problems[0].file == 'ontology.ttl'
    assert reason in problems[0].reason


# owl:sameAs in a position other than the predicate: each of these would
# have inference store `s owl:sameAs o` (prp-spo1, prp-eqp1/2, prp-inv,
# prp-spo2, cls-hv1), so the profile is refused (REQ-01, REQ-09).
SAME_AS_ELSEWHERE = [
    'aig:alias rdfs:subPropertyOf owl:sameAs .',
    'aig:alias owl:equivalentProperty owl:sameAs .',
    'aig:p owl:inverseOf owl:sameAs .',
    'owl:sameAs owl:propertyChainAxiom ( aig:p aig:q ) .',
    'aig:C rdfs:subClassOf [ owl:onProperty owl:sameAs ; owl:hasValue aig:x ] .',
]


@pytest.mark.django_db
@pytest.mark.parametrize('body', SAME_AS_ELSEWHERE)
def test_owl_same_as_in_any_position_is_refused_and_nothing_is_derived(tmp_path, body):
    record(new_id(), document('A-ID', 'Doc A', '7.0'))
    directory = write_profile(tmp_path / 'p', ontology=PREFIXES + '\n' + body + '\n',
                              recognition=PREFIXES + RECOGNITION)
    store_path = tmp_path / 'store'
    with pytest.raises(profile.ProfileRefused) as caught:
        driver.open_store(store_path, directory, make_registry())
    problems = caught.value.problems
    assert [(p.file, p.line, p.construct) for p in problems] == [('ontology.ttl', 10, 'owl:sameAs')]
    assert 'equality construct' in problems[0].reason and 'REQ-09' in problems[0].reason
    assert str(problems[0]).startswith('ontology.ttl:10: owl:sameAs — ')
    assert not store_path.exists()


def test_constructs_owl_2_rl_admits_on_their_side_load(tmp_path):
    loaded = profile.load(write_profile(tmp_path / 'p', ontology=PREFIXES + '''
aig:Citing owl:equivalentClass [ owl:intersectionOf ( aig:Entity [ owl:onProperty aig:kind ; owl:hasValue aig:x ] ) ] .
[ owl:onProperty aig:cites ; owl:someValuesFrom aig:Document ] rdfs:subClassOf aig:Citing .
[ owl:unionOf ( aig:Section aig:Item ) ] rdfs:subClassOf aig:Entity .
aig:Document rdfs:subClassOf [ owl:onProperty aig:parent ; owl:maxCardinality 0 ] ,
    [ owl:onProperty aig:cites ; owl:allValuesFrom aig:Entity ] ,
    [ owl:complementOf aig:Section ] .
aig:citedBy owl:inverseOf aig:cites .
aig:cites a owl:TransitiveProperty , owl:AsymmetricProperty .
aig:near a owl:SymmetricProperty .
aig:grandparent owl:propertyChainAxiom ( aig:parent aig:parent ) .
aig:Section owl:disjointWith aig:Item .
[ a owl:AllDisjointClasses ; owl:members ( aig:Document aig:Section aig:Item ) ] .
aig:cites rdfs:domain aig:Entity ; rdfs:range aig:Entity .
'''))
    assert loaded.rules.inverses


def test_every_problem_is_reported_at_once_in_file_and_line_order(tmp_path):
    directory = write_profile(tmp_path / 'p', a=PREFIXES + '\naig:p a owl:FunctionalProperty .\n',
                              b=PREFIXES + '\n\naig:a owl:sameAs aig:b .\n')
    problems = _refused(directory)
    assert [(p.file, p.line, p.construct) for p in problems] == [
        ('a.ttl', 10, 'owl:FunctionalProperty'), ('b.ttl', 11, 'owl:sameAs')]


def test_the_line_is_the_constructs_own_within_a_multiline_statement(tmp_path):
    text = PREFIXES + '''
# A comment, with "a quote, and a full stop.
aig:Item a owl:Class ;
    rdfs:label "an item. With a full stop" ;
    rdfs:subClassOf _:r .
_:r owl:onProperty aig:inDocument ;
    rdfs:comment """two
lines""" ;
    owl:someValuesFrom aig:Document .
'''
    problems = _refused(write_profile(tmp_path / 'p', ontology=text))
    # The labelled blank node stays one node across statements.
    assert [(p.line, p.construct) for p in problems] == [(17, 'owl:someValuesFrom on the superclass side')]


def test_a_profile_directory_without_turtle_is_refused(tmp_path):
    (tmp_path / 'empty').mkdir()
    assert 'no Turtle file' in _refused(tmp_path / 'empty')[0].reason


def test_the_lexer_keeps_strings_iris_and_brackets_intact():
    statements = turtle.read(PREFIXES + '''<urn:x:a> <urn:x:b> "a . b" , 1.5 , """c .
d""" .
PREFIX ex: <urn:ex:>
ex:c ex:d [ ex:e ( ex:f ex:g ) ] . ex:h ex:i ex:j .
''', 'f')
    spans = [(s.start_line, s.end_line, len(s.triples)) for s in statements if s.triples]
    assert spans == [(9, 10, 3), (12, 12, 6), (12, 12, 1)]
    with pytest.raises(turtle.TurtleError) as caught:
        turtle.read('<urn:x:a> <urn:x:b> "open\n', 'f')
    assert caught.value.line == 1


# --- REQ-02: the recognition vocabulary ----------------------------------------

def test_a_recognition_term_the_vocabulary_does_not_define_is_refused(tmp_path):
    problems = _refused(write_profile(tmp_path / 'p', recognition=PREFIXES + '''
aig:recognition a rec:Recognition ;
    rec:identifierField "Document ID" ;
    rec:summaryField "Summary" .
'''))
    assert [(p.line, p.construct) for p in problems] == [(12, 'rec:summaryField')]
    assert 'not a term of the recognition vocabulary' in problems[0].reason


@pytest.mark.parametrize('body, construct', [
    ('rec:localIdentifier "REQ-[0-9" ', 'rec:localIdentifier'),
    ('rec:identifierField "Document ID" , "Doc ID" ', 'rec:identifierField'),
    ('rec:citationForm rec:Prose ', 'rec:Prose'),
    ('rec:titleField "Title" ; rec:titleSource rec:FirstLevelOneHeading ', 'rec:titleSource'),
])
def test_recognition_the_fixed_parsers_cannot_read_is_refused(tmp_path, body, construct):
    problems = _refused(write_profile(tmp_path / 'p', recognition=PREFIXES + f'aig:r a rec:Recognition ; {body}.\n'))
    assert construct in [p.construct for p in problems]


def test_recognition_is_read_as_declared(tmp_path):
    loaded = profile.load(write_profile(tmp_path / 'p', recognition=PREFIXES + '''
aig:r a rec:Recognition ;
    rec:identifierField "Doc Number" ;
    rec:titleField "Title" ;
    rec:localIdentifier "RULE-[0-9]+" ;
    rec:citationForm rec:Bare .
'''))
    r = loaded.recognition
    assert (r.identifier_field, r.title_field, r.title_from_first_heading) == ('Doc Number', 'Title', False)
    assert r.local_identifier_patterns == ('RULE-[0-9]+',)
    assert r.citation_forms == frozenset({'bare'})
    assert r.target_version_field is None and r.path_field is None


# --- REQ-03: AI Gang's profile -------------------------------------------------

def test_ai_gangs_profile_declares_its_recognition():
    r = profile.load(profile.BUILT_IN).recognition
    assert r.identifier_field == 'Document ID'
    assert r.title_from_first_heading and r.title_field is None
    assert r.target_version_field == 'Target version'
    assert r.path_field == 'Path'
    assert r.specification_class == NamedNode(AIG + 'SpecificationDocument')
    assert r.section_number_sign == '§'
    assert r.citation_forms == frozenset({'qualified', 'link-ids', 'anchor', 'bare'})
    patterns = [re.compile(p) for p in r.local_identifier_patterns]

    def defines(token):
        return any(p.fullmatch(token) for p in patterns)

    for token in ('REQ-01', 'GOAL-02', 'SUCCESS-03', 'AC-04', 'OQ-05', 'INV-06', 'REQ-12a', 'REQ-123'):
        assert defines(token), token
    for token in ('REQ-', 'SR-20', 'BF-01', 'REQ-01-02', 'req-01'):
        assert not defines(token), token
    path = re.compile(r.repository_path_pattern)
    assert path.findall('scope: services/core/artifacts/models.py:213-241 and _x/y.md.') == [
        'services/core/artifacts/models.py', '_x/y.md']
    assert path.findall('README.md, a/b, 1x/y.py, https://example.com/a.html') == []


def test_ai_gangs_specification_class_is_a_document_class():
    rules = profile.load(profile.BUILT_IN).rules
    assert NamedNode(AIG + 'Document') in rules.superclasses[NamedNode(AIG + 'SpecificationDocument')]
    for kind in ('Document', 'Section', 'Item'):
        assert NamedNode(AIG + 'Entity') in rules.superclasses[NamedNode(AIG + kind)]


def test_ai_gangs_profile_holds_conventions_not_documents():
    for path in profile.BUILT_IN.glob('*.ttl'):
        text = path.read_text()
        # No document's identifier, and nothing of a management corpus.
        assert not re.search(r'\b(FEATURE|PRD|BRIEF)-[A-Z0-9-]+\b', text), path.name
        # Lifecycle Profile REQ-06: a check's command, an aig:invocation string, is data that names a tool
        # of the project; nothing else of a management corpus is.
        assert 'strategy/' not in re.sub(r'aig:invocation\s+"[^"\n]*"', '', text), path.name


# --- REQ-10: standard vocabularies, and nothing fetched -------------------------

def test_ai_gangs_profile_maps_its_terms_to_dublin_core():
    rules = profile.load(profile.BUILT_IN).rules
    for term, standard in (('cites', 'references'), ('supersedes', 'replaces'),
                           ('documentIdentifier', 'identifier'), ('title', 'title')):
        assert rules.superproperties[NamedNode(AIG + term)] == {NamedNode(DCTERMS + standard): 'prp-spo1'}
    assert rules.inverses[NamedNode(AIG + 'supersedes')] == {NamedNode(AIG + 'supersededBy'): 'prp-inv2'}


def test_ai_gangs_profile_declares_every_standard_term_it_uses():
    loaded = profile.load(profile.BUILT_IN)
    used = {term.value for t in loaded.triples for term in (t.subject, t.predicate, t.object)
            if isinstance(term, NamedNode) and term.value.startswith((DCTERMS, SKOS))}
    declared = {t.subject.value for t in loaded.triples if t.predicate == NamedNode(
        'http://www.w3.org/1999/02/22-rdf-syntax-ns#type') and isinstance(t.subject, NamedNode)}
    assert used and used <= declared
    imports = {t.object for t in loaded.triples if t.predicate == NamedNode(OWL + 'imports')}
    assert len(imports) == 3


def test_a_remote_import_is_refused_and_nothing_is_fetched(tmp_path, monkeypatch):
    connections = []
    monkeypatch.setattr(socket.socket, 'connect', lambda self, address: connections.append(address))
    monkeypatch.setattr(socket, 'getaddrinfo', lambda *a, **k: connections.append(a) or [])
    problems = _refused(write_profile(tmp_path / 'p', ontology=PREFIXES + '''
<urn:test:profile> a owl:Ontology ;
    owl:imports <http://purl.org/dc/terms/> .
'''))
    assert [(p.file, p.line, p.construct) for p in problems] == [
        ('ontology.ttl', 11, 'owl:imports <http://purl.org/dc/terms/>')]
    assert 'loading it never fetches' in problems[0].reason
    assert connections == []


def test_an_import_of_one_of_the_profiles_own_files_loads(tmp_path):
    profile.load(write_profile(tmp_path / 'p', main=PREFIXES + '''
<urn:test:main> a owl:Ontology ; owl:imports <urn:test:other> .
''', other=PREFIXES + '<urn:test:other> a owl:Ontology .\n'))
