"""The Semantic Query Interface's endpoint, over real HTTP
(strategy/v7.0/features/semantic-query-interface.md REQ-01 … REQ-06,
REQ-08, REQ-10; Document Declarations REQ-02's "no way to set a
declaration").

Every test sends real requests to the endpoint ``memory-semantics`` serves,
answered by its real query process over the real store.
"""

import json
import socket
import threading
import time
import urllib.parse

import pytest
from django.db import connection
from django.utils import timezone
from pyoxigraph import RdfFormat, parse

from index.embedding import pinned
from index.models import CLASS_PLATFORM, EMBEDDING_BYTES, SCOPE_PLATFORM, IndexUnit
from semantics import query
from semantics.models import SemanticQuery
from semantics.vocabulary import INTERNAL_GRAPH
from tests.test_semantics_query_support import (  # noqa: F401 - fixtures
    _production_cache_is_fresh, corpus, http, meta_core, served)

pytestmark = pytest.mark.django_db(transaction=True)

PREFIX = 'PREFIX aig: <urn:vertair:ontology:>\n'
JSON_RESULTS = 'application/sparql-results+json'


# --- REQ-01: SELECT, ASK, CONSTRUCT and DESCRIBE, each in its format --------------

def test_each_query_form_returns_its_declared_format(served):
    ids = corpus(served)
    a = f'<urn:vertair:artifact:{ids["A"]}>'
    select = served.sparql(PREFIX + f'SELECT ?id WHERE {{ {a} aig:documentIdentifier ?id }}')
    assert select.status == 200 and select.headers['Content-Type'] == JSON_RESULTS
    assert select.json['head']['vars'] == ['id']
    assert select.rows() == [{'id': 'FEATURE-A'}]

    ask = served.sparql(PREFIX + f'ASK {{ {a} aig:documentIdentifier "FEATURE-A" }}', how='form')
    assert ask.status == 200 and ask.headers['Content-Type'] == JSON_RESULTS
    assert ask.json == {'head': {}, 'boolean': True}

    construct = served.sparql(PREFIX + f'CONSTRUCT {{ {a} aig:documentIdentifier ?id }} '
                                       f'WHERE {{ {a} aig:documentIdentifier ?id }}', how='direct')
    assert construct.status == 200 and construct.headers['Content-Type'].startswith('text/turtle')
    triples = list(parse(construct.body, format=RdfFormat.TURTLE))
    assert [(t.subject.value, t.object.value) for t in triples] == [(f'urn:vertair:artifact:{ids["A"]}',
                                                                      'FEATURE-A')]

    describe = served.sparql(f'DESCRIBE {a}')
    assert describe.status == 200 and describe.headers['Content-Type'].startswith('text/turtle')
    described = {(t.predicate.value, t.object.value) for t in parse(describe.body, format=RdfFormat.TURTLE)}
    assert ('urn:vertair:ontology:documentIdentifier', 'FEATURE-A') in described


def test_a_query_that_is_not_sparql_is_refused_with_the_parsers_reason(served):
    response = served.sparql('SELECT WHERE nonsense')
    assert response.status == 400 and 'error' in response.json
    assert SemanticQuery.objects.get(pk=response.record).status == 400


# --- REQ-02: read-only, on both protocol operations ---------------------------------

UPDATES = ('INSERT DATA { GRAPH <urn:vertair:semantics:graph:x> { <urn:x> <urn:y> "z" } }',
           'DELETE WHERE { GRAPH ?g { ?s ?p ?o } }')


@pytest.mark.parametrize('text', UPDATES)
def test_an_update_is_refused_by_both_operations_and_the_store_is_unchanged(served, text):
    corpus(served)
    before = served.quads()
    url = f'{served.url}/sparql'
    attempts = [
        # The update operation: its own media type, and the form's update parameter.
        http(url, method='POST', body=text.encode(), content_type='application/sparql-update'),
        http(url, method='POST', body=urllib.parse.urlencode({'update': text}).encode(),
             content_type='application/x-www-form-urlencoded'),
        # In a query string.
        http(f'{url}?' + urllib.parse.urlencode({'update': text})),
        # The query operation carrying an update, by each of its three forms.
        served.sparql(text), served.sparql(text, how='form'), served.sparql(text, how='direct'),
    ]
    for response in attempts:
        assert response.status == 403, response.body
        assert 'read-only' in response.json['error'] and response.json['refused'] == 'update'
        entry = SemanticQuery.objects.get(pk=response.record)
        assert entry.text == text and entry.refusal and entry.status == 403
    assert served.quads() == before
    # And the query process's copy is unchanged: everything is still there.
    assert served.sparql(PREFIX + 'ASK { ?s aig:documentIdentifier "FEATURE-A" }').json['boolean'] is True


def test_the_graph_store_methods_are_refused_as_read_only(served):
    for method in ('PUT', 'DELETE', 'PATCH'):
        response = http(f'{served.url}/sparql', method=method, body=b'<urn:a> <urn:b> <urn:c> .',
                        content_type='text/turtle')
        assert response.status == 405 and 'read-only' in response.json['error']


def test_no_request_can_set_a_declaration(served):
    """Document Declarations REQ-02: the semantic query interface offers no
    way to set a declaration. Every write form is refused and the declared
    identifier is what the document declares."""
    ids = corpus(served)
    a = f'<urn:vertair:artifact:{ids["A"]}>'
    for text in (f'INSERT DATA {{ {a} <urn:vertair:ontology:documentIdentifier> "FORGED" }}',
                 f'DELETE {{ ?g {{ {a} ?p ?o }} }} WHERE {{ GRAPH ?g {{ {a} ?p ?o }} }}',
                 f'WITH <urn:vertair:semantics:graph:x> INSERT {{ {a} <urn:p> "x" }} WHERE {{}}',
                 'LOAD <http://example.invalid/forged.ttl>', 'CLEAR ALL', 'DROP ALL'):
        assert served.sparql(text, how='direct').status == 403
        assert http(f'{served.url}/sparql', method='POST', body=text.encode(),
                    content_type='application/sparql-update').status == 403
    rows = served.sparql(PREFIX + f'SELECT ?id WHERE {{ {a} aig:documentIdentifier ?id }}').rows()
    assert rows == [{'id': 'FEATURE-A'}]


# --- REQ-03: every query and its result are recorded ---------------------------------

def test_a_query_and_its_exact_result_are_recoverable_from_the_record(served):
    corpus(served)
    text = PREFIX + 'SELECT ?d ?id WHERE { ?d aig:documentIdentifier ?id } ORDER BY ?id'
    response = served.sparql(text)
    assert response.status == 200 and len(response.rows()) == 3
    recovered = http(f'{served.url}/sparql/queries/{response.record}')
    assert recovered.status == 200
    entry = recovered.json
    assert entry['text'] == text and entry['operation'] == 'query' and entry['status'] == 200
    assert entry['response'].encode('utf-8') == response.body
    assert entry['mediaType'] == JSON_RESULTS and entry['resultCount'] == 3
    assert entry['incomplete'] is False and entry['bound'] is None and entry['refusal'] is None
    assert http(f'{served.url}/sparql/queries/999999999').status == 404


def test_the_record_is_not_queryable_as_statements(served):
    corpus(served)
    marker = 'recorded-marker-6f1c'
    first = served.sparql(PREFIX + f'SELECT ?s WHERE {{ ?s ?p "{marker}" }}')
    assert first.rows() == []
    served.settle()
    for text in (f'SELECT * WHERE {{ ?s ?p ?o FILTER(CONTAINS(STR(?o), "{marker}")) }}',
                 f'SELECT * WHERE {{ GRAPH ?g {{ ?s ?p ?o FILTER(CONTAINS(STR(?o), "{marker}")) }} }}'):
        assert served.sparql(text).rows() == []


def test_a_query_that_cannot_be_recorded_returns_no_result(served, monkeypatch):
    corpus(served)
    from django.db import DatabaseError

    def refuse(*args, **kwargs):
        raise DatabaseError('the database is down')

    monkeypatch.setattr(SemanticQuery.objects, 'create', refuse)
    response = served.sparql(PREFIX + 'SELECT ?id WHERE { ?d aig:documentIdentifier ?id }')
    assert response.status == 503 and 'withheld' in response.json['error']
    assert b'FEATURE' not in response.body and 'Vertair-Query-Record' not in response.headers


# --- REQ-04: the project is the only scope ------------------------------------------

def test_the_request_has_no_scope_or_instance_field(served):
    corpus(served)
    text = PREFIX + 'SELECT ?id WHERE { ?d aig:documentIdentifier ?id }'
    for extra in ({'scope': 'platform'}, {'scope': 'project'}, {'project': 'other'}, {'instance': 'x'},
                  {'tenant': 'y'}):
        response = http(f'{served.url}/sparql?' + urllib.parse.urlencode({'query': text, **extra}))
        assert response.status == 400 and list(extra)[0] in response.json['error']
        form = http(f'{served.url}/sparql', method='POST', body=urllib.parse.urlencode({'query': text, **extra})
                    .encode(), content_type='application/x-www-form-urlencoded')
        assert form.status == 400


def test_a_query_cannot_name_its_own_dataset(served):
    corpus(served)
    internal = str(INTERNAL_GRAPH)
    text = PREFIX + 'SELECT ?id WHERE { ?d aig:documentIdentifier ?id }'
    for name in ('default-graph-uri', 'named-graph-uri'):
        response = http(f'{served.url}/sparql?' + urllib.parse.urlencode({'query': text, name: internal}))
        assert response.status == 400 and response.json['refused'] == 'dataset'
    for clause in (f'FROM {internal}', f'FROM NAMED {internal}', 'FROM <http://other-instance.example/graph>'):
        response = served.sparql(f'SELECT * {clause} WHERE {{ ?s ?p ?o }}')
        assert response.status == 400 and response.json['refused'] == 'dataset'


def test_the_internal_and_stash_graphs_are_never_served(served):
    corpus(served)
    store = served.store
    internal = list(store.quads_for_pattern(None, None, None, INTERNAL_GRAPH))
    stash = [q for q in store if q.graph_name.value.startswith('urn:vertair:semantics:stash')]
    assert internal and stash     # the store holds both, and the corpus's citations are stashed
    graphs = {r['g'] for r in served.sparql('SELECT DISTINCT ?g WHERE { GRAPH ?g { ?s ?p ?o } }').rows()}
    assert graphs and all(g.startswith(('urn:vertair:semantics:graph:', 'urn:vertair:semantics:meta:'))
                          for g in graphs)
    assert served.sparql(f'ASK {{ GRAPH {INTERNAL_GRAPH} {{ ?s ?p ?o }} }}').json['boolean'] is False
    for q in internal[:5] + stash[:5]:
        assert served.sparql(f'ASK {{ {q.subject} {q.predicate} {q.object} }}').json['boolean'] is False
    assert served.sparql('ASK { ?s <urn:test:query:citation> ?o }').json['boolean'] is False
    # Every served statement is in the store's served graphs.
    rows = served.sparql('SELECT ?g ?s ?p ?o WHERE { GRAPH ?g { ?s ?p ?o } }').rows()
    stored = {(q.graph_name.value, q.subject.value, q.predicate.value, q.object.value) for q in store}
    assert all((r['g'], r['s'], r['p'], r['o']) in stored for r in rows)


def test_a_platform_scope_document_is_never_served(served):
    """AC-07's first clause in the suite: V6 has indexed a platform-scope
    document carrying a Document ID; no query returns any statement about
    it (Document Declarations REQ-01 confines derivation to the library)."""
    IndexUnit.objects.create(
        source_class=CLASS_PLATFORM, scope=SCOPE_PLATFORM, source_key='platform:docs/PLATFORM.md',
        reference={'commit': 'a' * 40, 'path': 'docs/PLATFORM.md', 'lineStart': 1, 'lineEnd': 5,
                   'offset': 0, 'end': 90}, indexed_at=timezone.now(), embedding=bytes(EMBEDDING_BYTES),
        embedding_model=pinned(),
        text='# Platform document\n\n| Field | Value |\n| --- | --- |\n| Document ID | PLATFORM-DOC-7 |\n')
    corpus(served)
    for text in ('SELECT * WHERE { ?s ?p ?o FILTER(CONTAINS(STR(?o), "PLATFORM")) }',
                 'SELECT * WHERE { ?s ?p ?o FILTER(CONTAINS(STR(?s), "PLATFORM")) }'):
        assert served.sparql(text).rows() == []


# --- REQ-06: the bounds -----------------------------------------------------------------

def _heavy():
    # A cross product of the whole served dataset with itself, three times.
    return 'SELECT (COUNT(*) AS ?n) WHERE { ?a ?b ?c . ?d ?e ?f . ?g ?h ?i . ?j ?k ?l }'


def test_a_query_past_the_time_bound_gets_the_bound_response_and_is_recorded_as_cut_short(served, monkeypatch):
    corpus(served)
    monkeypatch.setattr(query, 'TIME_LIMIT_SECONDS', 0.5)
    started = time.monotonic()
    response = served.sparql(_heavy())
    assert time.monotonic() - started < 5
    assert response.status == 422 and response.headers['Vertair-Bound'] == 'time'
    assert response.json['bound'] == 'time' and response.json['limit'] == 0.5
    assert 'results' not in response.json and 'boolean' not in response.json
    entry = SemanticQuery.objects.get(pk=response.record)
    assert entry.bound == 'time' and entry.status == 422 and entry.result_count is None
    # The query process was ended; the next query starts a new one, with
    # every served statement.
    after = served.sparql(PREFIX + 'SELECT ?id WHERE { ?d aig:documentIdentifier ?id }')
    assert after.status == 200 and len(after.rows()) == 3


def test_a_result_past_the_size_bound_gets_the_bound_response_and_no_partial_result(served, monkeypatch):
    corpus(served)
    monkeypatch.setattr(query, 'RESULT_LIMIT', 3)
    exact = served.sparql(PREFIX + 'SELECT ?id WHERE { ?d aig:documentIdentifier ?id }')
    assert exact.status == 200 and len(exact.rows()) == 3     # at the bound, complete
    for text, unit in ((PREFIX + 'SELECT ?s WHERE { ?s aig:title ?t }', 'rows'),
                       ('CONSTRUCT { ?s ?p ?o } WHERE { ?s ?p ?o }', 'triples'),
                       ('DESCRIBE ?s WHERE { ?s ?p ?o }', 'triples')):
        response = served.sparql(text)
        assert response.status == 422 and response.headers['Vertair-Bound'] == 'result-size'
        assert response.json == {'error': response.json['error'], 'bound': 'result-size', 'limit': 3,
                                 'unit': unit}
        entry = SemanticQuery.objects.get(pk=response.record)
        assert entry.bound == 'result-size' and json.loads(entry.response)['bound'] == 'result-size'


def test_the_declared_bounds(served):
    assert (query.TIME_LIMIT_SECONDS, query.RESULT_LIMIT, query.PORT) == (10.0, 10_000, 9300)


# --- REQ-08: incomplete results say so ------------------------------------------------

def test_lag_is_reported_on_every_response_and_cleared_when_derived(served):
    corpus(served)
    text = PREFIX + 'SELECT ?id WHERE { ?d aig:documentIdentifier ?id }'
    assert served.sparql(text).incomplete is False
    # Derivation is paused (the loop does not step) while a new document's
    # extraction becomes current: the lag the driver reports.
    served.document('# Late\n\n| Field | Value |\n| --- | --- |\n| Document ID | LATE |\n')
    lagging = served.sparql(text)
    assert lagging.status == 200 and lagging.incomplete is True
    assert 'not derived yet' in lagging.headers['Vertair-Incomplete-Reasons']
    assert SemanticQuery.objects.get(pk=lagging.record).incomplete is True
    refused = served.sparql('INSERT DATA { <urn:a> <urn:b> <urn:c> }')
    assert refused.status == 403 and refused.incomplete is True
    # Derivation resumes; the signal is gone and the document is there.
    served.settle()
    caught_up = served.sparql(text)
    assert caught_up.incomplete is False and 'Vertair-Incomplete-Reasons' not in caught_up.headers
    assert {r['id'] for r in caught_up.rows()} == {'FEATURE-A', 'FEATURE-B', 'FEATURE-C', 'LATE'}
    assert SemanticQuery.objects.get(pk=caught_up.record).incomplete is False


def test_a_step_not_yet_copied_to_the_query_process_is_reported_and_a_query_brings_it_up(served):
    corpus(served)
    served.document('# Next\n\n| Field | Value |\n| --- | --- |\n| Document ID | NEXT |\n')
    served.cache.catch_up()
    while served.semantics.step().get('derived'):
        pass     # derived; the loop has not yet brought the endpoint's copy up to the store
    assert served.semantics.status()['incomplete'] is False
    assert served.endpoint.signal() == (True, ['the served statements are being brought up to the store'])
    # A query brings the copy up to the store before it runs, so it is answered
    # from what is derived, and complete.
    response = served.sparql(PREFIX + 'ASK { ?d aig:documentIdentifier "NEXT" }')
    assert response.json['boolean'] is True and response.incomplete is False
    assert served.endpoint.signal() == (False, [])


# --- REQ-10: a federated query is refused, and nothing leaves -----------------------

def test_a_service_query_is_refused_and_sends_nothing(served):
    corpus(served)
    listener = socket.socket()
    listener.bind(('127.0.0.1', 0))
    listener.listen(5)
    listener.settimeout(1.5)
    port = listener.getsockname()[1]
    connections = []

    def accept():
        while True:
            try:
                conn, _ = listener.accept()
            except (socket.timeout, OSError):
                return
            connections.append(conn.recv(4096))
            conn.close()

    watcher = threading.Thread(target=accept)
    watcher.start()
    remote = f'<http://127.0.0.1:{port}/sparql>'
    texts = [f'SELECT * WHERE {{ SERVICE {remote} {{ ?s ?p ?o }} }}',
             f'SELECT * WHERE {{ SERVICE SILENT {remote} {{ ?s ?p ?o }} }}',
             f'select * where {{ ?s ?p ?o . service{remote}{{ ?s ?p ?x }} }}',
             f'SELECT * WHERE {{ ?s <urn:vertair:ontology:documentIdentifier> ?id .SeRvIcE {remote} {{ ?s ?p ?id }} }}',
             f'PREFIX svc: <urn:x:>\nSELECT * WHERE {{ VALUES ?e {{ {remote} }} SERVICE ?e {{ ?s ?p ?o }} }}']
    for text in texts:
        for how in ('get', 'form', 'direct'):
            response = served.sparql(text, how=how)
            assert response.status == 403 and response.json['refused'] == 'service', (text, response.body)
            assert 'outside the deployment' in response.json['error']
            assert SemanticQuery.objects.get(pk=response.record).refusal
    watcher.join()
    listener.close()
    assert connections == []


def test_the_word_service_in_data_is_not_a_service_clause(served):
    corpus(served)
    rows = served.sparql(PREFIX + 'SELECT ?p WHERE { ?e aig:namesPath ?p FILTER(CONTAINS(?p, "services")) '
                                  '# a SERVICE in a comment\n BIND("SERVICE <x>" AS ?service) } LIMIT 1').rows()
    assert rows and rows[0]['p'].startswith('services/')


# --- the address -----------------------------------------------------------------------

def test_unknown_routes_and_methods(served):
    assert http(f'{served.url}/other').status == 404
    assert http(f'{served.url}/sparql/queries/1', method='POST', body=b'').status == 404
    response = http(f'{served.url}/sparql', method='POST', body=b'SELECT * WHERE {}', content_type='text/plain')
    assert response.status == 415


def test_no_connection_is_left_open_by_a_request(served):
    corpus(served)
    with connection.cursor() as cursor:
        cursor.execute('SELECT count(*) FROM pg_stat_activity WHERE datname = current_database()')
        before = cursor.fetchone()[0]
    for _ in range(5):
        served.sparql(PREFIX + 'ASK { ?s ?p ?o }')
    time.sleep(0.2)
    with connection.cursor() as cursor:
        cursor.execute('SELECT count(*) FROM pg_stat_activity WHERE datname = current_database()')
        assert cursor.fetchone()[0] <= before
