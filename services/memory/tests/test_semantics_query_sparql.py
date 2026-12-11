"""Reading SPARQL without running it (semantics/query/sparql.py) and the
protocol's request reading (semantics/query/protocol.py): the decisions the
endpoint makes before any query runs — an update refused (REQ-02), a
federated query refused (REQ-10; build brief I-112), a dataset or a scope
refused (REQ-04). The endpoint tests send the same through HTTP; these pin
the reading itself, including the forms a refusal must not be fooled by.
"""

import pytest
from pyoxigraph import Store

from semantics.query import protocol, sparql

SERVICE_CLAUSES = [
    'SELECT * WHERE { SERVICE <http://x/sparql> { ?s ?p ?o } }',
    'select * where { service <http://x/sparql> { ?s ?p ?o } }',
    'SELECT * WHERE { SeRvIcE SILENT <http://x/sparql> { ?s ?p ?o } }',
    'SELECT * WHERE { SERVICE<http://x/sparql>{ ?s ?p ?o } }',
    'SELECT * WHERE { ?a ?b ?c .SERVICE <http://x/> { ?s ?p ?o } }',
    'SELECT * WHERE { ?a ?b ?c.SERVICE <http://x/> { ?s ?p ?o } }',
    'SELECT * WHERE { VALUES ?e { <http://x/> } SERVICE ?e { ?s ?p ?o } }',
    'SELECT * WHERE { ?a ?b "x" . # a comment\nSERVICE <http://x/> { ?s ?p ?o } }',
    'SELECT * WHERE { ?a ?b """long "string"\nover lines""" . SERVICE <http://x/> { ?s ?p ?o } }',
    "SELECT * WHERE { ?a ?b 'it\\'s' . SERVICE <http://x/> { ?s ?p ?o } }",
    'PREFIX ex: <urn:x:>\nSELECT * WHERE { ?a ex:p\\#q ?c . SERVICE <http://x/> { ?s ?p ?o } }',
    'SELECT * WHERE { FILTER(?a<?b) SERVICE <http://x/> { ?s ?p ?o } }',
    'SELECT * WHERE { ?a ?b "x"@en . SERVICE <http://x/> { ?s ?p ?o } }',
    'SELECT * WHERE { \\u0053ERVICE <http://x/> { ?s ?p ?o } }',
    'SELECT * WHERE { { SELECT * WHERE { SERVICE <http://x/> { ?s ?p ?o } } } }',
    'ASK { SERVICE <http://x/> { ?s ?p ?o } }',
    'CONSTRUCT { ?s ?p ?o } WHERE { SERVICE <http://x/> { ?s ?p ?o } }',
]

NOT_SERVICE = [
    'SELECT * WHERE { ?s ?p "SERVICE <http://x/> { }" }',
    "SELECT * WHERE { ?s ?p 'service' }",
    'SELECT * WHERE { ?s ?p """a SERVICE\nclause""" }',
    'SELECT * WHERE { ?s <urn:x:SERVICE> ?o }',
    'SELECT * WHERE { ?service ?p ?o }',
    'SELECT * WHERE { $service ?p ?o }',
    'PREFIX service: <urn:x:>\nSELECT * WHERE { ?s service:p ?o }',
    'PREFIX ex: <urn:x:>\nSELECT * WHERE { ?s ex:service ?o . ?s ex:a.SERVICE ?x }',
    'SELECT * WHERE { _:service ?p ?o }',
    'SELECT * WHERE { ?s ?p ?o } # SERVICE <http://x/> { }',
    'SELECT * WHERE { ?s ?p "x"@service }',
]


@pytest.mark.parametrize('text', SERVICE_CLAUSES)
def test_a_service_clause_is_found_however_it_is_written(text):
    assert sparql.names_service(text)


@pytest.mark.parametrize('text', NOT_SERVICE)
def test_the_word_service_elsewhere_is_not_a_service_clause(text):
    assert not sparql.names_service(text)


@pytest.mark.parametrize('text', [t for t in SERVICE_CLAUSES if '\\u0053' not in t])
def test_each_service_form_is_one_oxigraph_reads_as_a_query(text):
    """The forms above are ones SPARQL accepts, so the scan is tested on what
    could run: Oxigraph parses each. The endpoint is a URN, which no HTTP
    client can reach, so nothing is sent if an ASK evaluates it."""
    store = Store()
    try:
        store.query(text.replace('<http://x/sparql>', '<urn:x:unreachable>').replace('<http://x/>',
                                                                                    '<urn:x:unreachable>'))
    except SyntaxError as err:
        pytest.fail(f'not SPARQL: {err}')
    except Exception:  # noqa: BLE001 - parsed; the clause failed against a URN, as it must
        pass


@pytest.mark.parametrize('text', [
    'INSERT DATA { <urn:a> <urn:b> <urn:c> }',
    'DELETE WHERE { ?s ?p ?o }',
    'delete data { <urn:a> <urn:b> <urn:c> }',
    'PREFIX x: <urn:x:>\nBASE <urn:b:>\nINSERT { ?s x:p 1 } WHERE { ?s ?p ?o }',
    'WITH <urn:g> DELETE { ?s ?p ?o } WHERE { ?s ?p ?o }',
    'LOAD <http://example.invalid/x.ttl>', 'CLEAR ALL', 'DROP GRAPH <urn:g>', 'CREATE GRAPH <urn:g>',
    'ADD <urn:a> TO <urn:b>', 'MOVE <urn:a> TO <urn:b>', 'COPY <urn:a> TO <urn:b>',
    '# INSERT is only in this comment\nDELETE DATA { <urn:a> <urn:b> <urn:c> }',
])
def test_an_update_is_recognized(text):
    assert sparql.is_update(text)


@pytest.mark.parametrize('text', [
    'SELECT * WHERE { ?s ?p ?o }',
    'PREFIX insert: <urn:x:>\nSELECT * WHERE { ?s insert:p ?o }',
    '# DELETE everything\nASK { ?s ?p ?o }',
    'SELECT ?insert WHERE { ?insert ?p "DELETE" }',
    'DESCRIBE <urn:x:DROP>',
])
def test_a_query_is_not_an_update(text):
    assert not sparql.is_update(text)


def test_a_dataset_clause_is_found():
    assert sparql.names_dataset('SELECT * FROM <urn:g> WHERE { ?s ?p ?o }')
    assert sparql.names_dataset('select * from named <urn:g> where { graph ?g { ?s ?p ?o } }')
    assert not sparql.names_dataset('SELECT * WHERE { ?s <urn:x:from> "FROM <urn:g>" }')


# --- the protocol's reading ---------------------------------------------------------

def test_the_protocol_reads_a_query_by_each_of_its_three_forms():
    text = 'SELECT * WHERE { ?s ?p ?o }'
    from urllib.parse import urlencode
    for read in (protocol.read('GET', None, urlencode({'query': text}), b''),
                 protocol.read('POST', protocol.FORM, '', urlencode({'query': text}).encode()),
                 protocol.read('POST', 'application/sparql-query; charset=utf-8', '', text.encode())):
        assert read == protocol.Request('query', text)


def test_the_update_operation_is_refused_without_reading_it():
    refused = protocol.read('POST', protocol.SPARQL_UPDATE, '', b'not even SPARQL')
    assert isinstance(refused, protocol.Refusal)
    assert (refused.status, refused.operation, refused.kind, refused.text) == (403, 'update', 'update',
                                                                                'not even SPARQL')
    refused = protocol.read('POST', protocol.FORM, 'scope=platform', b'update=CLEAR+ALL')
    assert (refused.status, refused.kind) == (403, 'update')


def test_the_protocol_refuses_what_it_does_not_define():
    assert protocol.read('GET', None, '', b'').status == 400
    assert protocol.read('GET', None, 'query=ASK%7B%7D&query=ASK%7B%7D', b'').status == 400
    assert protocol.read('POST', 'text/plain', '', b'ASK {}').status == 415
    refused = protocol.read('GET', None, 'query=ASK%7B%7D&scope=platform', b'')
    assert refused.status == 400 and 'scope' in refused.reason and refused.kind == 'request'
