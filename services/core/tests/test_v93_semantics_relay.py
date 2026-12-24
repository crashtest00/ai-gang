"""
v9.3 Ontology View REQ-01 to REQ-03, Core's relays, through Core's real HTTP
routes (Django's test client, middleware and URL conf included) and a stub
Memory that is a real HTTP server on a real socket, so the relay's ``urllib``
makes a real call. The stub records each request it receives.

Two stubs stand for the two Memory services: the semantic query interface
(``MEMORY_SEMANTICS_URL``) and memory-api (``MEMORY_API_URL``). The profile the
memory-api stub serves is a fixed byte string in the shape T1's route
specifies. No test calls a model.
"""

from __future__ import annotations

import json
import socket
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlsplit

import pytest

from library import semantics
from tests.test_library_app_support import AGENT, bearer, csrf, issue, person

SELECT = b'SELECT ?s WHERE { ?s ?p ?o } LIMIT 5'
RESULTS = json.dumps({'head': {'vars': ['s']}, 'results': {'bindings': []}}).encode()
PROFILE = json.dumps({
    'classes': [{'iri': 'urn:vertair:ontology:Item', 'label': 'Item', 'comment': None, 'subClassOf': []}],
    'properties': [{'iri': 'urn:vertair:ontology:cites', 'kind': 'object', 'label': None, 'comment': 'cites',
                    'subPropertyOf': [], 'domain': [], 'range': []}],
}, sort_keys=True, separators=(',', ':')).encode()


class StubMemory:
    """A Memory service that records each request and answers from ``replies``,
    keyed by (method, path); an unlisted request answers 404."""

    def __init__(self):
        self.received = []
        self.replies = {}
        self.delay = 0.0
        stub = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def _answer(self):
                length = int(self.headers.get('Content-Length') or 0)
                parts = urlsplit(self.path)
                stub.received.append({
                    'method': self.command, 'path': parts.path, 'query': parts.query,
                    'body': self.rfile.read(length), 'headers': {k.lower(): v for k, v in self.headers.items()},
                })
                time.sleep(stub.delay)
                status, media, payload, headers = stub.replies.get(
                    (self.command, parts.path), (404, 'application/json', b'{"error":"not-found"}', {}))
                self.send_response(status)
                self.send_header('Content-Type', media)
                self.send_header('Content-Length', str(len(payload)))
                for key, value in headers.items():
                    self.send_header(key, value)
                self.end_headers()
                self.wfile.write(payload)

            do_GET = do_POST = _answer

        self.server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        self.url = f'http://127.0.0.1:{self.server.server_address[1]}'
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def close(self):
        self.server.shutdown()
        self.server.server_close()


@pytest.fixture
def semantics_stub(settings):
    stub = StubMemory()
    settings.MEMORY_SEMANTICS_URL = stub.url
    stub.replies[('POST', '/sparql')] = (
        200, 'application/sparql-results+json', RESULTS,
        {'Vertair-Incomplete': 'false', 'Vertair-Query-Record': '12'})
    yield stub
    stub.close()


@pytest.fixture
def api_stub(settings):
    stub = StubMemory()
    settings.MEMORY_API_URL = stub.url
    stub.replies[('GET', '/profile')] = (200, 'application/json', PROFILE, {})
    yield stub
    stub.close()


@pytest.fixture
def unreachable(settings):
    with socket.socket() as probe:
        probe.bind(('127.0.0.1', 0))
        url = f'http://127.0.0.1:{probe.getsockname()[1]}'
    settings.MEMORY_SEMANTICS_URL = url
    settings.MEMORY_API_URL = url


def sparql(client, body=SELECT, **headers):
    return client.post('/api/semantics/query', data=body, content_type='application/sparql-query',
                       headers={'X-CSRFToken': csrf(client), **headers})


# ------------------------------------------------------------------ REQ-01

def test_req01_a_select_returns_what_the_query_interface_returns_with_its_vertair_headers(db, semantics_stub):
    response = sparql(person())
    assert response.status_code == 200
    assert response.content == RESULTS
    assert response['Content-Type'] == 'application/sparql-results+json'
    assert response['Vertair-Incomplete'] == 'false'
    assert response['Vertair-Query-Record'] == '12'
    assert 'Vertair-Bound' not in response and 'Vertair-Incomplete-Reasons' not in response
    [seen] = semantics_stub.received
    assert (seen['method'], seen['path'], seen['query']) == ('POST', '/sparql', '')
    assert seen['body'] == SELECT
    assert seen['headers']['content-type'] == 'application/sparql-query'


def test_req01_every_vertair_header_memory_sends_is_returned_and_others_are_not(db, semantics_stub):
    semantics_stub.replies[('POST', '/sparql')] = (
        200, 'application/sparql-results+json', RESULTS,
        {'Vertair-Incomplete': 'true', 'Vertair-Incomplete-Reasons': 'derivation lags', 'Vertair-Query-Record': '3',
         'Vertair-Bound': 'result-size', 'X-Internal': 'secret'})
    response = sparql(person())
    for name, value in (('Vertair-Incomplete', 'true'), ('Vertair-Incomplete-Reasons', 'derivation lags'),
                        ('Vertair-Query-Record', '3'), ('Vertair-Bound', 'result-size')):
        assert response[name] == value
    assert 'X-Internal' not in response


def test_req01_a_bound_reached_is_memorys_422_with_its_error_and_bound(db, semantics_stub):
    body = json.dumps({'error': 'the result passed 10000 rows', 'bound': 'result-size'}).encode()
    semantics_stub.replies[('POST', '/sparql')] = (
        422, 'application/json', body, {'Vertair-Bound': 'result-size', 'Vertair-Incomplete': 'false',
                                        'Vertair-Query-Record': '4'})
    response = sparql(person())
    assert response.status_code == 422
    assert response.content == body
    assert json.loads(response.content)['bound'] == 'result-size'
    assert response['Vertair-Bound'] == 'result-size' and response['Vertair-Query-Record'] == '4'


def test_req01_an_update_is_memorys_403_refusal_returned_unchanged(db, semantics_stub):
    refusal = json.dumps({'error': 'update-refused'}).encode()
    semantics_stub.replies[('POST', '/sparql')] = (403, 'application/json', refusal, {'Vertair-Incomplete': 'false'})
    update = b'INSERT DATA { <urn:x> <urn:y> <urn:z> }'
    response = sparql(person(), update)
    assert response.status_code == 403
    assert response.content == refusal
    assert [seen['body'] for seen in semantics_stub.received] == [update]


def test_req01_core_relays_only_to_sparql_whatever_the_query_string_or_headers_say(db, semantics_stub):
    client = person()
    response = client.post('/api/semantics/query?path=/assertions&query=x', data=SELECT,
                           content_type='application/sparql-query',
                           headers={'X-CSRFToken': csrf(client), 'X-Assertion-Relay-Secret': 'forged',
                                    'X-Assertion-Actor': 'mallory'})
    assert response.status_code == 200
    [seen] = semantics_stub.received
    assert (seen['path'], seen['query']) == ('/sparql', '')
    assert 'x-assertion-relay-secret' not in seen['headers'] and 'x-assertion-actor' not in seen['headers']


def test_req01_no_session_is_401_with_login_and_nothing_is_relayed(db, semantics_stub):
    from django.test import Client
    response = Client().post('/api/semantics/query', data=SELECT, content_type='application/sparql-query')
    assert response.status_code == 401
    assert 'login' in response.json()
    assert semantics_stub.received == []


def test_req01_an_agent_token_is_403_and_nothing_is_relayed(db, semantics_stub):
    from django.test import Client
    token = issue(AGENT).token
    response = Client(enforce_csrf_checks=True).post(
        '/api/semantics/query', data=SELECT, content_type='application/sparql-query', headers=bearer(token))
    assert response.status_code == 403
    assert semantics_stub.received == []


def test_req01_a_get_with_a_session_is_405_and_a_post_without_the_csrf_token_is_403(db, semantics_stub):
    client = person()
    assert client.get('/api/semantics/query').status_code == 405
    assert client.post('/api/semantics/query', data=SELECT, content_type='application/sparql-query').status_code == 403
    assert semantics_stub.received == []


def test_req01_an_unreachable_memory_is_502_naming_it(db, unreachable):
    response = sparql(person())
    assert response.status_code == 502
    assert response.json()['error'] == 'gateway-unreachable' and 'Memory' in response.json()['message']


def test_req01_a_memory_that_does_not_answer_in_time_is_504(db, semantics_stub, monkeypatch):
    monkeypatch.setattr(semantics, 'RELAY_TIMEOUT_SECONDS', 0.3)
    semantics_stub.delay = 2
    response = sparql(person())
    assert response.status_code == 504
    assert response.json()['error'] == 'gateway-timeout' and 'Memory' in response.json()['message']


def test_req01_the_relay_waits_longer_than_the_query_interfaces_own_ten_second_bound():
    assert semantics.RELAY_TIMEOUT_SECONDS == 15


# ------------------------------------------------------------------ REQ-02

def test_req02_the_profile_is_memory_apis_bytes_returned_unchanged_and_identical_twice(db, api_stub):
    client = person()
    first, second = client.get('/api/semantics/profile'), client.get('/api/semantics/profile')
    assert first.status_code == 200
    assert first.content == second.content == PROFILE
    assert first['Content-Type'] == 'application/json'
    assert [(seen['method'], seen['path'], seen['query'], seen['body']) for seen in api_stub.received] == \
        [('GET', '/profile', '', b'')] * 2


def test_req02_the_profile_goes_to_memory_api_not_to_the_query_interface(db, api_stub, semantics_stub):
    assert person().get('/api/semantics/profile').status_code == 200
    assert semantics_stub.received == [] and len(api_stub.received) == 1


def test_req02_no_session_is_401_an_agent_token_403_and_a_post_405(db, api_stub):
    from django.test import Client
    assert Client().get('/api/semantics/profile').status_code == 401
    token = issue(AGENT).token
    assert Client().get('/api/semantics/profile', headers=bearer(token)).status_code == 403
    client = person()
    assert client.post('/api/semantics/profile', headers={'X-CSRFToken': csrf(client)}).status_code == 405
    assert api_stub.received == []


def test_req02_an_unreachable_memory_api_is_502_and_a_slow_one_504(db, api_stub, monkeypatch, settings):
    monkeypatch.setattr(semantics, 'RELAY_TIMEOUT_SECONDS', 0.3)
    api_stub.delay = 2
    response = person().get('/api/semantics/profile')
    assert response.status_code == 504 and response.json()['error'] == 'gateway-timeout'
    with socket.socket() as probe:
        probe.bind(('127.0.0.1', 0))
        settings.MEMORY_API_URL = f'http://127.0.0.1:{probe.getsockname()[1]}'
    response = person('grace').get('/api/semantics/profile')
    assert response.status_code == 502 and response.json()['error'] == 'gateway-unreachable'


# ------------------------------------------------------------------ REQ-03

IRI = 'urn:vertair:artifact:00000000-0000-0000-0000-000000000007'
READS = [
    ('/api/semantics/assertions', {'about': IRI}, '/assertions', 'about=' + 'urn%3Avertair%3Aartifact%3A'
     '00000000-0000-0000-0000-000000000007'),
    ('/api/semantics/assertions/7', {}, '/assertions/7', ''),
    ('/api/semantics/assertion-calls', {'assertion': '7'}, '/assertion-calls', 'assertion=7'),
]


@pytest.mark.parametrize('path,params,memory_path,memory_query', READS)
def test_req03_each_read_returns_what_memorys_route_returns_and_sends_no_relay_secret(
        db, semantics_stub, path, params, memory_path, memory_query):
    body = json.dumps({'about': IRI, 'assertions': [{'id': 7}]}).encode()
    semantics_stub.replies[('GET', memory_path)] = (200, 'application/json', body, {'Vertair-Assertion-Call': '41'})
    response = person().get(path, params)
    assert response.status_code == 200 and response.content == body
    assert response['Content-Type'] == 'application/json' and response['Vertair-Assertion-Call'] == '41'
    [seen] = semantics_stub.received
    assert (seen['method'], seen['path'], seen['query'], seen['body']) == ('GET', memory_path, memory_query, b'')
    assert 'x-assertion-relay-secret' not in seen['headers'] and 'x-assertion-actor' not in seen['headers']


@pytest.mark.parametrize('path,params,memory_path,memory_query', READS)
def test_req03_memorys_refusal_is_returned_unchanged(db, semantics_stub, path, params, memory_path, memory_query):
    semantics_stub.replies[('GET', memory_path)] = (404, 'application/json', b'{"error":"not-found"}', {})
    response = person().get(path, params)
    assert response.status_code == 404 and response.content == b'{"error":"not-found"}'


@pytest.mark.parametrize('path,params,memory_path,memory_query', READS)
def test_req03_no_session_is_401_an_agent_token_403_and_a_post_405(
        db, semantics_stub, path, params, memory_path, memory_query):
    from django.test import Client
    assert Client().get(path, params).status_code == 401
    assert Client().get(path, params, headers=bearer(issue(AGENT).token)).status_code == 403
    client = person()
    assert client.post(path, headers={'X-CSRFToken': csrf(client)}).status_code == 405
    assert semantics_stub.received == []


def test_req03_only_the_named_parameter_is_passed_on(db, semantics_stub):
    semantics_stub.replies[('GET', '/assertions')] = (200, 'application/json', b'{}', {})
    person().get('/api/semantics/assertions', {'about': IRI, 'other': 'x'})
    assert semantics_stub.received[0]['query'].startswith('about=') and 'other' not in semantics_stub.received[0]['query']


# ----------------------------------------------------------------- routing

def test_the_relay_routes_come_before_the_library_apis_last_route(db):
    from library import urls
    routes = [str(pattern.pattern) for pattern in urls.urlpatterns]
    assert routes[-1].startswith('^api')
    for route in ('api/semantics/query', 'api/semantics/profile', 'api/semantics/assertions',
                  'api/semantics/assertions/<int:assertion_id>', 'api/semantics/assertion-calls'):
        assert routes.index(route) < len(routes) - 1


def test_a_semantics_path_the_relay_does_not_name_is_404_and_reaches_no_memory(db, semantics_stub, api_stub):
    client = person()
    for path in ('/api/semantics/sparql', '/api/semantics/assertion-calls/7', '/api/semantics/lifecycle-x'):
        assert client.get(path).status_code == 404, path
    assert semantics_stub.received == [] and api_stub.received == []


def test_every_semantics_route_is_listed_in_the_modules_docstring_and_the_views_docstring():
    from library import urls, views
    served = [str(p.pattern) for p in urls.urlpatterns if str(p.pattern).startswith('api/semantics/')]
    assert len(served) == 6  # the lifecycle relay (Workflow View REQ-01) is the sixth
    for route in served:
        listed = '/' + route.replace('<int:assertion_id>', '<id>')
        assert listed in semantics.__doc__, route
    assert '/api/semantics/...' in views.__doc__
