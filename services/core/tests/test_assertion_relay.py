"""
v7.1 Assertions REQ-14, Core's half: the four assertion calls, authenticated
by the admin's session login and relayed to Memory with the relay secret and
the person's name; Memory's response, a refusal included, returned unchanged.

Every test drives Core's real HTTP route (Django's test client, middleware and
URL conf included) and a stub Memory that is a real HTTP server on a real
socket, so ``urllib`` makes a real call. The stub records what it received.
"""

from __future__ import annotations

import json
import re
import socket
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pytest
import requests
from django.contrib.auth import get_user_model
from django.test import Client

from tests.artifacts_support import give_second_factor

SECRET = 'a-test-only-relay-secret'
CALLS = [
    ('/assertions', '/assertions'),
    ('/proposals', '/proposals'),
    ('/assertions/7/promote', '/assertions/7/promote'),
    ('/assertions/7/reject', '/assertions/7/reject'),
]


class StubMemory:
    """A Memory that records each request and answers from ``reply``."""

    def __init__(self):
        self.received = []
        self.reply = (201, {'id': 1}, {'Vertair-Assertion-Call': '41'})
        self.delay = 0.0
        stub = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_POST(self):
                length = int(self.headers.get('Content-Length') or 0)
                stub.received.append({
                    'path': self.path, 'body': self.rfile.read(length),
                    'headers': {k.lower(): v for k, v in self.headers.items()},
                })
                time.sleep(stub.delay)
                status, payload, headers = stub.reply
                data = json.dumps(payload).encode()
                self.send_response(status)
                self.send_header('Content-Type', 'application/json')
                self.send_header('Content-Length', str(len(data)))
                for key, value in headers.items():
                    self.send_header(key, value)
                self.end_headers()
                self.wfile.write(data)

        self.server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        self.url = f'http://127.0.0.1:{self.server.server_address[1]}'
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def close(self):
        self.server.shutdown()
        self.server.server_close()


@pytest.fixture
def memory(settings):
    stub = StubMemory()
    settings.MEMORY_SEMANTICS_URL = stub.url
    settings.ASSERTION_RELAY_SECRET = SECRET
    settings.ASSERTION_RELAY_TIMEOUT_SECONDS = 30
    yield stub
    stub.close()


def person(db, username='ada', *, active=True, staff=True):
    User = get_user_model()
    user = User.objects.create_user(username, f'{username}@example.com', 'password123',
                                    is_staff=staff, is_active=active)
    return user


def logged_in(db, username='ada'):
    give_second_factor(person(db, username))
    client = Client()
    assert client.login(username=username, password='password123')
    return client


def post(client, path, body=None):
    return client.post(path, data=json.dumps(body or {}), content_type='application/json')


@pytest.mark.parametrize('path,relayed', CALLS)
def test_a_logged_in_person_is_relayed_with_the_secret_and_their_name(db, memory, path, relayed):
    client = logged_in(db)
    response = post(client, path, {'text': 'x'})
    assert response.status_code == 201
    assert len(memory.received) == 1
    seen = memory.received[0]
    assert seen['path'] == relayed
    assert json.loads(seen['body']) == {'text': 'x'}
    assert seen['headers']['x-assertion-relay-secret'] == SECRET
    assert seen['headers']['x-assertion-actor'] == 'ada'
    assert json.loads(response.content) == {'id': 1}
    assert response['Vertair-Assertion-Call'] == '41'


@pytest.mark.parametrize('path,relayed', CALLS)
def test_a_caller_without_a_session_login_is_refused_and_nothing_is_relayed(db, memory, path, relayed):
    response = post(Client(), path, {'text': 'x'})
    assert response.status_code == 401
    assert memory.received == []


@pytest.mark.parametrize('path,relayed', CALLS)
def test_an_inactive_caller_is_refused_and_nothing_is_relayed(db, memory, path, relayed):
    client = logged_in(db)
    get_user_model().objects.filter(username='ada').update(is_active=False)
    response = post(client, path, {'text': 'x'})
    assert response.status_code in (401, 403)  # an inactive user's session no longer authenticates
    assert memory.received == []


def test_an_inactive_but_authenticated_user_is_refused_403(db, memory, rf=None):
    from django.test import RequestFactory
    from assertion_relay import views
    user = person(db, 'dormant', active=False)
    request = RequestFactory().post('/assertions', data='{}', content_type='application/json')
    request.user = user
    assert views.enter(request).status_code == 403
    assert memory.received == []


def test_the_actor_is_the_authenticated_username_whatever_the_caller_sends(db, memory):
    client = logged_in(db, 'grace')
    post(client, '/assertions', {'actor': 'mallory'})
    response = client.post('/assertions', data='{}', content_type='application/json',
                           HTTP_X_ASSERTION_ACTOR='mallory', HTTP_X_ASSERTION_RELAY_SECRET='forged')
    assert response.status_code == 201
    for seen in memory.received:
        assert seen['headers']['x-assertion-actor'] == 'grace'
        assert seen['headers']['x-assertion-relay-secret'] == SECRET


@pytest.mark.parametrize('status,error', [
    (403, 'relay-required'), (400, 'actor-required'), (400, 'invalid-request'),
    (422, 'unknown-entity'), (422, 'evidence-unresolved'), (503, 'source-unavailable'),
    (404, 'not-found'), (409, 'invalid-state'),
])
def test_memorys_refusal_reaches_the_person_unchanged(db, memory, status, error):
    memory.reply = (status, {'error': error, 'message': 'why', 'state': 'rejected'}, {'Vertair-Assertion-Call': '9'})
    response = post(logged_in(db), '/assertions/7/promote')
    assert response.status_code == status
    assert json.loads(response.content) == {'error': error, 'message': 'why', 'state': 'rejected'}
    assert response['Vertair-Assertion-Call'] == '9'


def test_only_post_is_offered(db, memory):
    client = logged_in(db)
    for path, _ in CALLS:
        assert client.get(path).status_code == 405
    assert memory.received == []


def test_the_session_calls_are_csrf_protected(db, memory):
    give_second_factor(person(db))
    client = Client(enforce_csrf_checks=True)
    assert client.login(username='ada', password='password123')
    assert post(client, '/assertions').status_code == 403
    assert memory.received == []


def test_an_unreachable_memory_is_a_gateway_error_naming_it(db, settings):
    with socket.socket() as probe:
        probe.bind(('127.0.0.1', 0))
        port = probe.getsockname()[1]
    settings.MEMORY_SEMANTICS_URL = f'http://127.0.0.1:{port}'
    settings.ASSERTION_RELAY_SECRET = SECRET
    response = post(logged_in(db), '/assertions')
    assert response.status_code == 502
    body = json.loads(response.content)
    assert body['error'] == 'gateway-unreachable'
    assert 'Memory' in body['message']


def test_a_memory_that_does_not_answer_in_time_is_a_gateway_timeout(db, memory, settings):
    settings.ASSERTION_RELAY_TIMEOUT_SECONDS = 0.3
    memory.delay = 2
    response = post(logged_in(db), '/assertions')
    assert response.status_code == 504
    assert json.loads(response.content)['error'] == 'gateway-timeout'


def test_without_a_relay_secret_core_relays_nothing(db, memory, settings):
    settings.ASSERTION_RELAY_SECRET = ''
    response = post(logged_in(db), '/assertions')
    assert response.status_code == 503
    assert memory.received == []


def test_core_serves_another_request_while_a_slow_relayed_call_is_pending(transactional_db, memory, live_server, settings):
    """A relayed call answered after more than 30 s (a proposal run) does not
    stop Core answering another request: the server is threaded."""
    settings.ASSERTION_RELAY_TIMEOUT_SECONDS = 120
    memory.delay = 31
    give_second_factor(get_user_model().objects.create_user('ada', 'ada@example.com', 'password123', is_staff=True))
    login = Client()
    assert login.login(username='ada', password='password123')
    session = requests.Session()
    session.cookies.set('sessionid', login.cookies['sessionid'].value)
    session.cookies.set('csrftoken', 'c' * 32)
    session.headers['X-CSRFToken'] = 'c' * 32
    result = {}

    def slow():
        began = time.monotonic()
        result['response'] = session.post(live_server.url + '/proposals', json={'sources': ['a']}, timeout=120)
        result['took'] = time.monotonic() - began

    worker = threading.Thread(target=slow)
    worker.start()
    deadline = time.monotonic() + 10
    while not memory.received and time.monotonic() < deadline:
        time.sleep(0.05)
    assert memory.received, 'the slow call never reached Memory'
    began = time.monotonic()
    health = requests.get(live_server.url + '/health', timeout=10)
    assert health.status_code == 200
    assert time.monotonic() - began < 5
    assert worker.is_alive(), 'the slow call should still be pending'
    worker.join(timeout=120)
    assert result['response'].status_code == 201
    assert result['took'] > 30


def test_core_is_served_with_threaded_workers_and_a_timeout_the_relay_never_outlasts():
    """core-api's gunicorn command: threaded, and its timeout is not below
    the relay's own HTTP timeout (both 3600 s, I-63)."""
    from django.conf import settings
    compose = (Path(__file__).resolve().parents[1] / 'docker-compose.yml').read_text()
    command = re.search(r'^\s*command: (gunicorn core\.wsgi:application .*)$', compose, re.M).group(1)
    assert '--worker-class gthread' in command
    assert int(re.search(r'--threads (\d+)', command).group(1)) > 1
    timeout = int(re.search(r'--timeout (\d+)', command).group(1))
    assert timeout == 3600
    assert timeout >= settings.ASSERTION_RELAY_TIMEOUT_SECONDS == 3600


def test_core_keeps_an_idle_connection_longer_than_any_client_does():
    """core-api's gunicorn command keeps an idle connection open for at least
    60 s (BF-081). gunicorn's default is 2 s, but Node's fetch keeps a
    connection for about 4 s and reuses it. A client polling every 2 s
    (setup/runtime/checkout.ts's LOCK_WAIT_MS) then sometimes sends on a
    connection Core is closing, and fails with "fetch failed". When the server
    keeps the connection longer than the client, the client closes first."""
    compose = (Path(__file__).resolve().parents[1] / 'docker-compose.yml').read_text()
    command = re.search(r'^\s*command: (gunicorn core\.wsgi:application .*)$', compose, re.M).group(1)
    keep_alive = re.search(r'--keep-alive (\d+)', command)
    assert keep_alive, command
    assert int(keep_alive.group(1)) >= 60


def test_memory_keeps_an_idle_connection_longer_than_any_client_does():
    """memory-api's gunicorn command keeps an idle connection open for at
    least 60 s too (BF-081, Memory's half), for the same reason as Core's: a
    client that reuses a connection gunicorn is closing fails with "fetch
    failed". Memory's Dockerfile CMD must equal this command
    (test_the_dockerfile_cmd_is_the_compose_command), so it carries the flag
    as well."""
    compose = (Path(__file__).resolve().parents[2] / 'memory' / 'docker-compose.yml').read_text()
    command = re.search(r'^\s*command: (gunicorn memory\.wsgi:application .*)$', compose, re.M).group(1)
    keep_alive = re.search(r'--keep-alive (\d+)', command)
    assert keep_alive, command
    assert int(keep_alive.group(1)) >= 60
