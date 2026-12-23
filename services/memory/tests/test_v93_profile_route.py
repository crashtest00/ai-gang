"""Ontology View REQ-02, memory-api's half: ``GET /profile`` as memory-api
serves it, through the real route (Django's test client and the URL conf).

The built-in profile's expected answer is counted from its Turtle files with
pyoxigraph directly, not through the profile loader or the view's reader, so
the check can disagree with them. No model is called anywhere in this file."""

import json
import logging

import pytest
from django.test import Client
from pyoxigraph import NamedNode, RdfFormat, parse

from lifecycle import profile as profile_view
from lifecycle import views
from semantics import profile
from semantics.vocabulary import OWL, RDF, RDFS
from tests.semantics_support import BASE, PREFIXES, write_profile

# No ``django_db`` mark anywhere in this file: pytest-django refuses any
# database access, so a passing test proves the route needs none.

RDF_TYPE = NamedNode(RDF + 'type')
PROPERTY_TYPES = {OWL + 'ObjectProperty': 'object', OWL + 'DatatypeProperty': 'datatype', RDF + 'Property': 'property'}


def read(client=None) -> dict:
    response = (client or Client()).get('/profile')
    assert response.status_code == 200
    return json.loads(response.content)


def built_in_quads():
    quads = []
    for path in sorted(profile.BUILT_IN.glob('*.ttl')):
        quads += parse(path.read_bytes(), format=RdfFormat.TURTLE, base_iri='urn:test:base:')
    return quads


def serve(monkeypatch, tmp_path, ontology: str) -> Client:
    loaded = profile.load(write_profile(tmp_path / 'p', ontology=PREFIXES + ontology))
    monkeypatch.setattr(views, 'built_in', lambda: loaded)
    return Client()


def test_every_class_and_typed_property_of_the_built_in_profile_is_listed_once():
    quads = built_in_quads()
    classes = {q.subject.value for q in quads
               if q.predicate == RDF_TYPE and q.object == NamedNode(OWL + 'Class') and isinstance(q.subject, NamedNode)}
    typed = {q.subject.value for q in quads
             if q.predicate == RDF_TYPE and q.object.value in PROPERTY_TYPES and isinstance(q.subject, NamedNode)}
    assert classes and typed
    answer = read()
    assert [c['iri'] for c in answer['classes']] == sorted(classes)
    assert [p['iri'] for p in answer['properties']] == sorted(typed)
    assert list(answer) == ['classes', 'properties']


def test_the_built_in_answer_carries_each_terms_own_statements():
    quads = built_in_quads()
    answer = read()

    def values(subject, predicate):
        return {q.object.value for q in quads if q.subject.value == subject and q.predicate.value == RDFS + predicate
                if isinstance(q.subject, NamedNode)}

    for entry in answer['classes']:
        assert entry['subClassOf'] == sorted(
            q.object.value for q in quads if q.subject == NamedNode(entry['iri']) and
            q.predicate == NamedNode(RDFS + 'subClassOf') and isinstance(q.object, NamedNode))
        labels = values(entry['iri'], 'label')
        assert (entry['label'] in labels) if labels else entry['label'] is None
    for entry in answer['properties']:
        parents = values(entry['iri'], 'subPropertyOf')
        assert entry['subPropertyOf'] == sorted(parents)
        # SR-1-02: at the pin no property declares a domain or a range.
        assert entry['domain'] == [] == entry['range'] == sorted(values(entry['iri'], 'domain') | values(entry['iri'], 'range'))
    assert any(p['subPropertyOf'] for p in answer['properties'])
    assert any(c['subClassOf'] for c in answer['classes'])


def test_each_entry_has_exactly_the_agreed_fields_and_kinds():
    answer = read()
    assert all(list(c) == ['iri', 'label', 'comment', 'subClassOf'] for c in answer['classes'])
    assert all(list(p) == ['iri', 'kind', 'label', 'comment', 'subPropertyOf', 'domain', 'range']
               for p in answer['properties'])
    assert {p['kind'] for p in answer['properties']} <= {'object', 'datatype', 'property'}
    assert {'object', 'datatype', 'property'} <= {p['kind'] for p in answer['properties']}


def test_two_reads_are_byte_identical_and_sorted_by_iri():
    client = Client()
    first, second = client.get('/profile'), client.get('/profile')
    assert first.status_code == 200 and first['Content-Type'] == 'application/json'
    assert first.content == second.content
    answer = json.loads(first.content)
    for key in ('classes', 'properties'):
        iris = [e['iri'] for e in answer[key]]
        assert iris == sorted(iris) and len(iris) == len(set(iris))


@pytest.mark.parametrize('method', ['post', 'put', 'delete', 'patch'])
def test_every_write_method_is_refused_with_405(method):
    response = getattr(Client(), method)('/profile', data='{}', content_type='application/json')
    assert response.status_code == 405
    assert response['Allow'] == 'GET'


def test_the_read_is_logged_and_adds_no_caller_check(caplog):
    caplog.set_level(logging.INFO, logger='memory.reads')
    assert Client().get('/profile').status_code == 200
    assert [r.getMessage() for r in caplog.records if r.name == 'memory.reads'] == ['read GET /profile -> 200']


def test_the_route_reads_the_profile_the_lifecycle_route_reads(monkeypatch, tmp_path):
    client = serve(monkeypatch, tmp_path, 'aig:Only a owl:Class ; rdfs:label "Only" .\n')
    assert read(client)['classes'] == [{'iri': 'urn:vertair:ontology:Only', 'label': 'Only', 'comment': None,
                                        'subClassOf': []}]
    assert views.built_in() is views.built_in()
    assert profile_view.views is views


def test_a_property_declares_kind_parents_domain_and_range(monkeypatch, tmp_path):
    client = serve(monkeypatch, tmp_path, '''
aig:A a owl:Class .
aig:B a owl:Class ; rdfs:subClassOf aig:A, [ a owl:Restriction ; owl:onProperty aig:rel ; owl:someValuesFrom aig:A ] .
aig:rel a owl:ObjectProperty ; rdfs:label "rel" ; rdfs:comment "relates" ;
    rdfs:domain aig:B, aig:A ; rdfs:range aig:A ; rdfs:subPropertyOf dcterms:references .
aig:val a owl:DatatypeProperty ; rdfs:range xsd:string .
aig:plain a rdf:Property .
aig:both a owl:ObjectProperty, rdf:Property .
dcterms:references a rdf:Property .
''')
    answer = read(client)
    classes = {c['iri']: c for c in answer['classes']}
    assert classes['urn:vertair:ontology:B']['subClassOf'] == ['urn:vertair:ontology:A']  # the blank node is no parent
    properties = {p['iri']: p for p in answer['properties']}
    rel = properties['urn:vertair:ontology:rel']
    assert rel['kind'] == 'object' and rel['label'] == 'rel' and rel['comment'] == 'relates'
    assert rel['domain'] == ['urn:vertair:ontology:A', 'urn:vertair:ontology:B']
    assert rel['range'] == ['urn:vertair:ontology:A']
    assert rel['subPropertyOf'] == ['http://purl.org/dc/terms/references']
    assert properties['urn:vertair:ontology:val']['kind'] == 'datatype'
    assert properties['urn:vertair:ontology:val']['range'] == ['http://www.w3.org/2001/XMLSchema#string']
    assert properties['urn:vertair:ontology:plain']['kind'] == 'property'
    assert properties['urn:vertair:ontology:plain']['label'] is None
    assert properties['urn:vertair:ontology:both']['kind'] == 'object'
    assert list(properties) == sorted(properties)
    assert 'urn:vertair:ontology:A' not in properties  # a class is not a property


def test_the_answer_needs_no_database(monkeypatch):
    import django.db
    monkeypatch.setattr(django.db.connection, 'cursor', lambda *a, **k: pytest.fail('the route opened the database'))
    assert Client().get('/profile').status_code == 200
