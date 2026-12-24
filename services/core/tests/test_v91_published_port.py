"""
Login and Remote Access REQ-05 … REQ-08: Core behind a TLS-terminating reverse
proxy. The settings that place it there (REQ-05), forwarded headers that count
only from a trusted proxy (REQ-06), the published port that serves person
routes only (REQ-07), and the HQ hostname (REQ-08).

Every check goes through Core's real request path. Django's test client sets
the connection's address (``REMOTE_ADDR``), the listening port
(``SERVER_PORT``) and the headers on each request, as the specification's §4
asks. The settings are read by importing ``core.settings`` in a fresh process
with the environment a test names. Where the listening socket itself matters,
a real gunicorn listens on two ports and is called over HTTP, from a chosen
loopback address.
"""

from __future__ import annotations

import ipaddress
import json
import os
import re
import socket
import subprocess
import sys
import time
import uuid
from http.cookies import SimpleCookie
from pathlib import Path
from urllib.parse import urlencode, urlsplit

import pytest
from django.conf import settings as django_settings
from django.db import connection
from django.test import Client
from django.urls import URLPattern, URLResolver, get_resolver
from django.urls.resolvers import RoutePattern

from access import proxy_settings
from artifacts.models import Artifact
from tests.artifacts_support import give_second_factor
from tests.test_assertion_relay import CALLS as ASSERTION_CALLS, StubMemory
from tests.test_assertion_relay import SECRET as RELAY_SECRET
from tests.test_v91_login import PASSWORD, make_user, totp
from workitems import registry
from workitems.models import OutboxEvent, WorkItem

CORE_DIR = Path(__file__).resolve().parents[1]
PUBLISHED = str(django_settings.PUBLISHED_CONTAINER_PORT)
INTERNAL = '9100'
LOGIN = '/accounts/login/'
AUTHENTICATE = '/accounts/2fa/authenticate/'
ENROL = '/accounts/2fa/totp/activate/'
PROJECT = 'test-project'

PROXY = '192.0.2.10'      # a trusted proxy's address
OUTSIDER = '198.51.100.7'  # a machine that is not a trusted proxy
TRUSTED = [ipaddress.ip_network(PROXY)]


# --------------------------------------------------------------------------- support

class PortClient(Client):
    """Django's test client, with the listening port the request arrived on.
    The test client sets ``SERVER_PORT`` on every request itself, so the port
    is set here, per request, as gunicorn sets it from the listener."""

    def __init__(self, port: str, **defaults):
        super().__init__(raise_request_exception=False, **defaults)
        self.port = port

    def request(self, **request):
        request['SERVER_PORT'] = self.port
        return super().request(**request)


def published(address='127.0.0.1', **defaults) -> PortClient:
    return PortClient(PUBLISHED, REMOTE_ADDR=address, **defaults)


def internal(address='172.18.0.5', **defaults) -> PortClient:
    return PortClient(INTERNAL, REMOTE_ADDR=address, **defaults)


@pytest.fixture
def trusted_proxy(settings):
    settings.TRUSTED_PROXY_NETWORKS = TRUSTED
    return PROXY


def post_password(client, password=PASSWORD, **headers):
    return client.post(LOGIN, {'login': 'ada', 'password': password}, **headers)


def refused_by_the_port_gate(response) -> bool:
    """The published port's own 404, as distinct from a view's or Django's
    routing's 404 (an HTML page). Django's test client empties the body of
    a response to HEAD, so for HEAD the plain-text type is what tells them
    apart."""
    if response.status_code != 404 or not response['Content-Type'].startswith('text/plain'):
        return False
    return response.content == (b'' if response.request['REQUEST_METHOD'] == 'HEAD' else b'Not Found\n')


def limited(response) -> bool:
    return response.status_code == 200 and b'Too many failed login attempts' in response.content


def settings_in_a_fresh_process(env: dict) -> subprocess.CompletedProcess:
    """Import ``core.settings`` as Core does at start, with ``env`` added to
    the environment, and print the settings REQ-05 sets as JSON."""
    script = (
        'import json, django\n'
        'django.setup()\n'
        'from django.conf import settings as s\n'
        'print(json.dumps({"ALLOWED_HOSTS": s.ALLOWED_HOSTS, "CSRF_TRUSTED_ORIGINS": s.CSRF_TRUSTED_ORIGINS,\n'
        '    "SESSION_COOKIE_SECURE": s.SESSION_COOKIE_SECURE, "CSRF_COOKIE_SECURE": s.CSRF_COOKIE_SECURE,\n'
        '    "TRUSTED_PROXY_NETWORKS": [str(n) for n in s.TRUSTED_PROXY_NETWORKS],\n'
        '    "SECURE_PROXY_SSL_HEADER": s.SECURE_PROXY_SSL_HEADER,\n'
        '    "USE_X_FORWARDED_HOST": s.USE_X_FORWARDED_HOST}))\n'
    )
    full = {k: v for k, v in os.environ.items() if not k.startswith('CORE_')}
    full.update({'DJANGO_SETTINGS_MODULE': 'core.settings', **env})
    return subprocess.run([sys.executable, '-c', script], cwd=str(CORE_DIR), env=full,
                          capture_output=True, text=True, timeout=120)


# --------------------------------------------------------------------------- REQ-05

FIXED_HOSTS = ['localhost', '127.0.0.1', '[::1]', 'core', 'core-api']


def test_req05_with_none_of_the_three_set_core_answers_only_its_fixed_names_with_ordinary_cookies():
    result = settings_in_a_fresh_process({})
    assert result.returncode == 0, result.stderr
    loaded = json.loads(result.stdout)
    assert loaded['ALLOWED_HOSTS'] == FIXED_HOSTS
    assert loaded['CSRF_TRUSTED_ORIGINS'] == []
    assert loaded['SESSION_COOKIE_SECURE'] is False and loaded['CSRF_COOKIE_SECURE'] is False
    assert loaded['TRUSTED_PROXY_NETWORKS'] == []
    # DJANGO_ALLOWED_HOSTS, whose default was `*`, is no longer read.
    result = settings_in_a_fresh_process({'DJANGO_ALLOWED_HOSTS': '*'})
    assert json.loads(result.stdout)['ALLOWED_HOSTS'] == FIXED_HOSTS
    assert 'DJANGO_ALLOWED_HOSTS' not in (CORE_DIR / 'core' / 'settings.py').read_text()
    assert 'DJANGO_ALLOWED_HOSTS' not in (CORE_DIR / '.env.example').read_text()


def test_req05_with_the_settings_set_each_origin_is_trusted_its_host_accepted_and_cookies_secure():
    result = settings_in_a_fresh_process({
        'CORE_PUBLIC_ORIGINS': 'https://Vertair.example.com, https://hq.example.com:8443,https://[2001:db8::1]',
        'CORE_TRUSTED_PROXIES': '192.0.2.10, 192.0.2.64/26,2001:db8::/64',
    })
    assert result.returncode == 0, result.stderr
    loaded = json.loads(result.stdout)
    assert loaded['ALLOWED_HOSTS'] == FIXED_HOSTS + ['vertair.example.com', 'hq.example.com', '[2001:db8::1]']
    assert loaded['CSRF_TRUSTED_ORIGINS'] == ['https://vertair.example.com', 'https://hq.example.com:8443',
                                              'https://[2001:db8::1]']
    assert loaded['SESSION_COOKIE_SECURE'] is True and loaded['CSRF_COOKIE_SECURE'] is True
    assert loaded['TRUSTED_PROXY_NETWORKS'] == ['192.0.2.10/32', '192.0.2.64/26', '2001:db8::/64']
    assert loaded['SECURE_PROXY_SSL_HEADER'] == ['HTTP_X_FORWARDED_PROTO', 'https']
    assert loaded['USE_X_FORWARDED_HOST'] is False  # Core never uses X-Forwarded-Host (REQ-06).


def test_req05_host_is_the_gateway_of_cores_own_default_route():
    gateway = proxy_settings.default_gateway()
    result = settings_in_a_fresh_process({'CORE_TRUSTED_PROXIES': 'host,192.0.2.10'})
    if gateway is None:
        assert result.returncode != 0
        assert 'CORE_TRUSTED_PROXIES lists host, but Core has no default route' in result.stderr
    else:
        assert result.returncode == 0, result.stderr
        assert json.loads(result.stdout)['TRUSTED_PROXY_NETWORKS'] == [f'{gateway}/32', '192.0.2.10/32']


def test_req05_the_default_route_is_read_from_the_kernels_routing_table(tmp_path):
    table = tmp_path / 'route'
    header = 'Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask\t\tMTU\tWindow\tIRTT\n'
    # 172.18.0.0/16 on eth0, then the default route through 172.18.0.1
    # (little-endian hex, as the kernel writes it).
    table.write_text(header
                     + 'eth0\t000012AC\t00000000\t0001\t0\t0\t0\t0000FFFF\t0\t0\t0\n'
                     + 'eth0\t00000000\t010012AC\t0003\t0\t0\t0\t00000000\t0\t0\t0\n')
    assert proxy_settings.default_gateway(str(table)) == '172.18.0.1'
    assert [str(n) for n in proxy_settings.trusted_proxies('host', str(table))] == ['172.18.0.1/32']
    table.write_text(header + 'eth0\t000012AC\t00000000\t0001\t0\t0\t0\t0000FFFF\t0\t0\t0\n')
    assert proxy_settings.default_gateway(str(table)) is None
    assert proxy_settings.default_gateway(str(tmp_path / 'missing')) is None


@pytest.mark.parametrize('name, value, message', [
    ('CORE_PUBLIC_ORIGINS', 'http://vertair.example.com',
     "CORE_PUBLIC_ORIGINS: 'http://vertair.example.com' is not https:// followed by a host and an optional port"),
    ('CORE_PUBLIC_ORIGINS', 'https://vertair.example.com/',
     "CORE_PUBLIC_ORIGINS: 'https://vertair.example.com/' is not https:// followed by a host"),
    ('CORE_PUBLIC_ORIGINS', 'https://vertair.example.com:0', "CORE_PUBLIC_ORIGINS: 'https://vertair.example.com:0'"),
    ('CORE_PUBLIC_ORIGINS', 'https://[not:an:address:at:all:x]', "CORE_PUBLIC_ORIGINS: 'https://[not:an:address"),
    ('CORE_TRUSTED_PROXIES', 'proxy.example.com',
     "CORE_TRUSTED_PROXIES: 'proxy.example.com' is neither an address, a range nor host"),
    ('CORE_TRUSTED_PROXIES', '192.0.2.10/33', "CORE_TRUSTED_PROXIES: '192.0.2.10/33' is neither"),
    ('CORE_TRUSTED_PROXIES', 'fe80::1%eth0', "CORE_TRUSTED_PROXIES: 'fe80::1%eth0' is neither"),
    ('CORE_TRUSTED_PROXIES', '::ffff:192.0.2.0/90', "CORE_TRUSTED_PROXIES: '::ffff:192.0.2.0/90' is neither"),
])
def test_req05_core_refuses_to_start_on_a_value_startup_would_have_refused(name, value, message):
    """Startup refuses these before any container exists (validate-env.sh, its
    own tests in setup/graphs/engine/test/startup-env.test.js). A value edited
    by hand into services/core/.env stops Core too, naming the setting."""
    env = {'CORE_PUBLIC_ORIGINS': 'https://vertair.example.com', 'CORE_TRUSTED_PROXIES': PROXY, name: value}
    result = settings_in_a_fresh_process(env)
    assert result.returncode != 0
    assert 'ImproperlyConfigured' in result.stderr and message in result.stderr, result.stderr


@pytest.mark.parametrize('client_for', [published, internal], ids=['published', 'internal'])
def test_req05_health_with_an_unlisted_host_answers_400_on_either_port(db, client_for):
    for host in ('evil.example', 'vertair.example.com', '192.0.2.99:9100', 'core.example'):
        assert client_for().get('/health', HTTP_HOST=host).status_code == 400, host
    for host in ('localhost', '127.0.0.1:9100', '[::1]:9100', 'core:9100', 'core', 'core-api:9100'):
        assert client_for().get('/health', HTTP_HOST=host).status_code == 200, host


@pytest.mark.parametrize('client_for', [published, internal], ids=['published', 'internal'])
def test_req05_with_a_public_origin_its_host_is_accepted_and_others_still_answer_400(db, settings, client_for):
    settings.ALLOWED_HOSTS = proxy_settings.allowed_hosts(['https://vertair.example.com'])
    assert client_for().get('/health', HTTP_HOST='vertair.example.com').status_code == 200
    assert client_for().get('/health', HTTP_HOST='core:9100').status_code == 200
    assert client_for().get('/health', HTTP_HOST='evil.example').status_code == 400


def test_req05_an_unlisted_host_is_refused_before_static_files_are_served(db):
    assert published().get('/static/admin/css/base.css').status_code == 200
    assert published().get('/static/admin/css/base.css', HTTP_HOST='evil.example').status_code == 400


# --------------------------------------------------------------------------- REQ-06

def test_req06_from_a_trusted_proxy_two_client_addresses_are_counted_separately(db, trusted_proxy):
    make_user()
    proxy = published(PROXY)
    for _ in range(5):
        assert not limited(post_password(proxy, 'wrong', HTTP_X_FORWARDED_FOR='203.0.113.1'))
    assert limited(post_password(proxy, HTTP_X_FORWARDED_FOR='203.0.113.1'))
    # The second person, through the same proxy, logs in as the same user.
    response = post_password(proxy, HTTP_X_FORWARDED_FOR='203.0.113.2')
    assert response.status_code == 302, response
    # And the proxy's own address has no count of its own.
    assert post_password(published(PROXY)).status_code == 302


def test_req06_from_a_machine_that_is_not_a_trusted_proxy_a_new_forwarded_address_each_time_still_reaches_the_limit(
        db, trusted_proxy):
    make_user()
    for index in range(5):
        response = post_password(published(OUTSIDER), 'wrong', HTTP_X_FORWARDED_FOR=f'203.0.113.{index + 10}')
        assert not limited(response), index
    assert limited(post_password(published(OUTSIDER), HTTP_X_FORWARDED_FOR='203.0.113.99'))
    assert limited(post_password(published(OUTSIDER)))


def test_req06_an_invented_entry_before_the_clients_is_ignored(db, trusted_proxy):
    make_user()
    proxy = published(PROXY)
    for index in range(5):
        response = post_password(proxy, 'wrong', HTTP_X_FORWARDED_FOR=f'10.66.0.{index}, 203.0.113.5')
        assert not limited(response), index
    assert limited(post_password(proxy, HTTP_X_FORWARDED_FOR='203.0.113.5'))
    assert limited(post_password(proxy, HTTP_X_FORWARDED_FOR='10.66.0.77,203.0.113.5'))
    assert post_password(proxy, HTTP_X_FORWARDED_FOR='203.0.113.5, 10.66.0.1').status_code == 302


@pytest.mark.parametrize('forwarded_for', [
    'not-an-address', '203.0.113.5:443', '[2001:db8::5]', '[2001:db8::5]:443', '203.0.113.5, ', '', ' ',
    '203.0.113.5,', 'fe80::1%eth0', '203.0.113.5 203.0.113.6', 'unknown',
])
def test_req06_a_last_entry_that_is_not_a_bare_address_answers_400_and_counts_nothing(
        db, trusted_proxy, forwarded_for):
    make_user()
    for port in (published, internal):
        for _ in range(3):
            response = post_password(port(PROXY), 'wrong', HTTP_X_FORWARDED_FOR=forwarded_for)
            assert response.status_code == 400, (forwarded_for, response)
            assert 'sessionid' not in response.cookies
    # Six refused attempts, and the proxy's own address, which a request with
    # no X-Forwarded-For counts as, still has its five.
    for _ in range(4):
        assert not limited(post_password(published(PROXY), 'wrong'))
    assert post_password(published(PROXY)).status_code == 302


def test_req06_bare_ipv4_and_ipv6_last_entries_are_accepted_with_spaces_trimmed(db, trusted_proxy):
    make_user()
    for forwarded_for in (' 203.0.113.5 ', '2001:db8::5', '10.0.0.1,  2001:db8::6  '):
        assert post_password(published(PROXY), HTTP_X_FORWARDED_FOR=forwarded_for).status_code == 302, forwarded_for


def test_req06_from_a_trusted_proxy_the_client_address_and_https_are_what_the_proxy_says(db, trusted_proxy):
    response = published(PROXY).get(LOGIN, HTTP_X_FORWARDED_FOR='10.9.9.9, 203.0.113.5',
                                     HTTP_X_FORWARDED_PROTO='https')
    assert response.status_code == 200
    assert response.wsgi_request.META['REMOTE_ADDR'] == '203.0.113.5'
    assert response.wsgi_request.is_secure()
    response = published(PROXY).get(LOGIN, HTTP_X_FORWARDED_PROTO='http')
    assert response.wsgi_request.META['REMOTE_ADDR'] == PROXY
    assert not response.wsgi_request.is_secure()


@pytest.mark.parametrize('client_for', [published, internal], ids=['published', 'internal'])
def test_req06_from_any_other_machine_both_headers_are_removed_before_anything_reads_them(
        db, trusted_proxy, client_for):
    response = client_for(OUTSIDER).get(LOGIN, HTTP_X_FORWARDED_FOR='not-an-address',
                                        HTTP_X_FORWARDED_PROTO='https')
    assert response.status_code == 200  # A malformed header from an outsider is not read at all.
    request = response.wsgi_request
    assert request.META['REMOTE_ADDR'] == OUTSIDER
    assert 'HTTP_X_FORWARDED_FOR' not in request.META and 'HTTP_X_FORWARDED_PROTO' not in request.META
    assert not request.is_secure()


def test_req06_with_no_trusted_proxy_listed_nobody_is_trusted(db, settings):
    settings.TRUSTED_PROXY_NETWORKS = []
    response = published('127.0.0.1').get(LOGIN, HTTP_X_FORWARDED_FOR='203.0.113.5', HTTP_X_FORWARDED_PROTO='https')
    assert response.wsgi_request.META['REMOTE_ADDR'] == '127.0.0.1'
    assert not response.wsgi_request.is_secure()


def test_req06_core_never_uses_x_forwarded_host(db, trusted_proxy):
    response = published(PROXY).get('/health', HTTP_HOST='core:9100', HTTP_X_FORWARDED_HOST='evil.example')
    assert response.status_code == 200
    assert response.wsgi_request.get_host() == 'core:9100'


def test_req06_a_trusted_proxy_written_in_ipv4_mapped_form_is_its_ipv4_network():
    networks = proxy_settings.trusted_proxies('::ffff:192.0.2.10, ::ffff:192.0.2.0/120, ::ffff:c000:20b, 2001:db8::/64')
    assert [str(n) for n in networks] == ['192.0.2.10/32', '192.0.2.0/24', '192.0.2.11/32', '2001:db8::/64']


@pytest.mark.parametrize('entry', ['::ffff:192.0.2.10', '::ffff:192.0.2.0/120'])
@pytest.mark.parametrize('peer', [PROXY, f'::ffff:{PROXY}'], ids=['ipv4-peer', 'mapped-peer'])
def test_req06_a_mapped_form_trusted_proxy_is_trusted_from_an_ipv4_or_mapped_peer(db, settings, entry, peer):
    settings.TRUSTED_PROXY_NETWORKS = proxy_settings.trusted_proxies(entry)
    response = published(peer).get(LOGIN, HTTP_X_FORWARDED_FOR='203.0.113.5', HTTP_X_FORWARDED_PROTO='https')
    assert response.status_code == 200
    assert response.wsgi_request.META['REMOTE_ADDR'] == '203.0.113.5'
    assert response.wsgi_request.is_secure()


def test_req06_an_ipv4_trusted_proxy_reported_as_a_mapped_peer_is_trusted_and_counts_by_the_last_entry(
        db, trusted_proxy):
    """A dual-stack listener reports the IPv4 proxy as ``::ffff:192.0.2.10``;
    it is still the trusted proxy, so each client is counted by the last
    X-Forwarded-For entry, a mapped entry as its IPv4 address."""
    make_user()
    proxy = published(f'::ffff:{PROXY}')
    response = proxy.get(LOGIN, HTTP_X_FORWARDED_FOR='10.9.9.9, 203.0.113.5')
    assert response.wsgi_request.META['REMOTE_ADDR'] == '203.0.113.5'
    for _ in range(5):
        assert not limited(post_password(proxy, 'wrong', HTTP_X_FORWARDED_FOR='203.0.113.5'))
    assert limited(post_password(proxy, HTTP_X_FORWARDED_FOR='203.0.113.5'))
    assert limited(post_password(proxy, HTTP_X_FORWARDED_FOR='::ffff:203.0.113.5'))
    # Another client through the same proxy, and the proxy itself, are not limited.
    assert post_password(proxy, HTTP_X_FORWARDED_FOR='203.0.113.6').status_code == 302
    assert post_password(published(f'::ffff:{PROXY}')).status_code == 302


# --------------------------------------------------------------------------- REQ-07

def _work_item_body():
    return json.dumps({'id': str(uuid.uuid4()), 'project': PROJECT, 'type': 'task', 'displayName': 'X'})


def _jira_body():
    return json.dumps({'webhookEvent': 'jira:issue_created', 'timestamp': 1000, 'issue': {
        'key': 'TP-1', 'fields': {'project': {'name': PROJECT, 'key': 'TP'}, 'summary': 'A ticket',
                                  'issuetype': {'name': 'Task'}}}})


# REQ-07's first acceptance check: each machine call, with what it would do.
MACHINE_CALLS = [
    ('post', '/admin/work-items', _work_item_body),
    ('get', '/work-items', None),
    ('get', f'/artifacts/{uuid.uuid4()}', None),
    ('post', '/artifacts/register', lambda: json.dumps({'path': '_incoming/agent/x.md'})),
    ('get', '/a2a/tasks', None),
    ('get', '/decision-records', None),
    ('get', f'/projects/{PROJECT}/mode', None),
    ('post', '/webhooks/jira', _jira_body),
    ('post', '/webhooks/jira?secret=s3cr3t', _jira_body),
]


def _state(redis_client):
    return (WorkItem.objects.count(), OutboxEvent.objects.count(), Artifact.objects.count(),
            redis_client.xlen(registry.webhook_stream_name(PROJECT)) if redis_client.exists(
                registry.webhook_stream_name(PROJECT)) else 0)


def _call(client, method, path, body, **headers):
    if body is None:
        return getattr(client, method)(path, **headers)
    return getattr(client, method)(path, data=body(), content_type='application/json', **headers)


@pytest.mark.parametrize('webhook_secret', [None, 's3cr3t'], ids=['no-webhook-secret', 'webhook-secret'])
def test_req07_on_the_published_port_each_machine_call_answers_404_and_changes_nothing(
        clean_db, redis_client, monkeypatch, trusted_proxy, webhook_secret):
    if webhook_secret:
        monkeypatch.setenv('WEBHOOK_SECRET', webhook_secret)
    else:
        monkeypatch.delenv('WEBHOOK_SECRET', raising=False)
    before = _state(redis_client)
    callers = {
        'trusted proxy': (published(PROXY), {'HTTP_X_FORWARDED_FOR': '203.0.113.5', 'HTTP_X_FORWARDED_PROTO': 'https'}),
        'loopback': (published('127.0.0.1'), {}),
        'Host core:9100': (published('127.0.0.1'), {'HTTP_HOST': 'core:9100'}),
        'unlisted Host': (published('127.0.0.1'), {'HTTP_HOST': 'evil.example'}),
        'malformed forwarded header': (published(PROXY), {'HTTP_X_FORWARDED_FOR': 'junk'}),
    }
    for label, (client, headers) in callers.items():
        for method, path, body in MACHINE_CALLS:
            response = _call(client, method, path, body, **headers)
            assert refused_by_the_port_gate(response), (label, method, path, response)
    assert _state(redis_client) == before

    # The same calls on the internal port still do what they did (REQ-07's
    # last paragraph): no credential, and the writes take effect.
    for method, path, body in MACHINE_CALLS:
        response = _call(internal(), method, path, body, HTTP_HOST='core:9100')
        assert not refused_by_the_port_gate(response), (method, path, response)
    after = _state(redis_client)
    assert after[0] == before[0] + 1, 'the internal port created the work item'
    assert after[3] > before[3], 'the internal port enqueued the webhook'


def test_req07_v82s_machine_routes_stay_off_the_published_port(db):
    work_item, artifact = uuid.uuid4(), uuid.uuid4()
    for method, path in (('post', f'/work-items/{work_item}/start-pass'), ('post', f'/work-items/{work_item}/record-pass'),
                         ('get', f'/work-items/{work_item}/pass-records'), ('get', f'/document-authors/{artifact}')):
        assert refused_by_the_port_gate(getattr(published(), method)(path)), path
        assert not refused_by_the_port_gate(getattr(internal(), method)(path)), path


# The table, as REQ-07 states it: exact paths, prefixes, and the four POST-only
# assertion calls.
TABLE_EXACT = {'/', '/api', '/health'}
TABLE_PREFIXES = ('/accounts/', '/django-admin/', '/api/', '/static/')
ASSERTION_PATHS = re.compile(r'/assertions|/assertions/[0-9]+/(promote|reject)|/proposals')

SAMPLES = {'uuid': str(uuid.UUID(int=7)), 'int': '7', 'str': 'sample', 'slug': 'sample', 'path': 'a/b'}


def _every_route(patterns, prefix=''):
    """Every URL pattern Core defines, as a concrete path, with the kind of
    pattern it came from."""
    for pattern in patterns:
        if isinstance(pattern, URLResolver):
            yield from _every_route(pattern.url_patterns, prefix + str(pattern.pattern))
        elif isinstance(pattern, URLPattern):
            route = prefix + str(pattern.pattern)
            if isinstance(pattern.pattern, RoutePattern) and '^' not in route:
                concrete = re.sub(r'<(?:(\w+):)?\w+>', lambda m: SAMPLES.get(m.group(1) or 'str', 'sample'), route)
                yield route, '/' + concrete
            else:
                yield route, None


def _in_table(path: str, method: str) -> bool:
    if path in TABLE_EXACT or path.startswith(TABLE_PREFIXES):
        return True
    return method == 'POST' and ASSERTION_PATHS.fullmatch(path) is not None


def test_req07_every_route_outside_the_table_answers_404_on_the_published_port(db, trusted_proxy):
    """The route walk: a route added later is refused on the published port
    until someone lists it in the table."""
    walked = list(_every_route(get_resolver().url_patterns))
    assert len(walked) > 40
    checked = 0
    for route, path in walked:
        if path is None:
            # A regular-expression route cannot be sampled here; each one Core
            # has is inside the table. A new one outside it fails until a
            # sample is written for it.
            assert route.startswith(('accounts/', 'django-admin/', '^api')), f'cannot walk {route!r}: add a sample for it'
            continue
        for method in ('GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'):
            if _in_table(path, method):
                continue
            for client, headers in ((published(), {}), (published(PROXY), {'HTTP_X_FORWARDED_FOR': '203.0.113.5'}),
                                    (published(), {'HTTP_HOST': 'core:9100'})):
                response = client.generic(method, path, **headers)
                assert refused_by_the_port_gate(response), (method, path, route, response)
                checked += 1
    assert checked > 200


def test_req07_the_tables_routes_are_served_on_the_published_port(db, settings):
    settings.MEMORY_SEMANTICS_URL = 'http://127.0.0.1:9'
    client = published()
    root = client.get('/')  # The UI's page (UI Core Views REQ-01); logged out, its login link.
    assert root.status_code == 200 and b'href="/accounts/login/?next=%2F"' in root.content
    assert client.get(LOGIN).status_code == 200
    signup = client.get('/accounts/signup/')  # REQ-01's own 404 under /accounts/, from Django's routing.
    assert signup.status_code == 404 and not refused_by_the_port_gate(signup)
    assert client.get('/django-admin/', follow=True).request['PATH_INFO'] == LOGIN
    assert client.get('/api/me').status_code == 401
    for path in ('/api', '/api/anything/else'):
        assert not refused_by_the_port_gate(client.get(path)), path
    assert client.get('/static/admin/css/base.css').status_code == 200
    assert client.get('/health').status_code == 200
    for path, _ in ASSERTION_CALLS:
        assert client.post(path).status_code == 401, path  # Each checks the session itself.
        assert refused_by_the_port_gate(client.get(path)), path   # POST only on this port.


@pytest.mark.parametrize('path', [
    '//work-items', '/work-items/', '/WORK-ITEMS', '/django-admin/../work-items', '/api/../work-items',
    '/static/../work-items', '/accounts/../work-items', '/health/../work-items', '/./work-items',
    '/assertions/../work-items', '/assertions/7/promote/../../../work-items',
])
def test_req07_no_spelling_of_a_machine_route_reaches_it_through_the_published_port(db, path):
    for method in ('get', 'post'):
        response = getattr(published(), method)(path)
        # Django's test client reads '//work-items' as a host, so it asks for
        # `/`, which serves the UI's page (UI Core Views REQ-01): 200 to GET
        # and 405 to POST, where the redirect it replaced answered 302.
        at_root = response.wsgi_request.path_info == '/' and response.status_code in (200, 405)
        assert response.status_code in (302, 401, 404) or at_root, (method, path, response)
        assert b'"work_items"' not in response.content and b'"items"' not in response.content, (method, path)


@pytest.fixture
def memory(settings):
    stub = StubMemory()
    settings.MEMORY_SEMANTICS_URL = stub.url
    settings.ASSERTION_RELAY_SECRET = RELAY_SECRET
    settings.ASSERTION_RELAY_TIMEOUT_SECONDS = 30
    yield stub
    stub.close()


@pytest.mark.parametrize('path, relayed', ASSERTION_CALLS)
def test_req07_each_assertion_call_succeeds_on_the_published_port_for_a_person_with_a_second_factor(
        db, memory, trusted_proxy, path, relayed):
    give_second_factor(make_user())
    client = published(PROXY)
    assert client.login(username='ada', password=PASSWORD)
    response = client.post(path, data=json.dumps({'text': 'x'}), content_type='application/json',
                           HTTP_X_FORWARDED_FOR='203.0.113.5')
    assert response.status_code == 201, response
    assert [seen['path'] for seen in memory.received] == [relayed]
    assert memory.received[0]['headers']['x-assertion-actor'] == 'ada'


@pytest.mark.parametrize('path, relayed', ASSERTION_CALLS)
def test_req07_each_assertion_call_is_refused_on_the_published_port_without_a_session_or_a_second_factor(
        db, memory, path, relayed):
    assert published().post(path, data='{}', content_type='application/json').status_code == 401
    make_user()
    unenrolled = published('10.4.0.1')
    assert post_password(unenrolled).status_code == 302  # Logged in, with no second factor.
    response = unenrolled.post(path, data='{}', content_type='application/json')
    assert response.status_code == 403 and response.json()['enrol'] == ENROL
    assert memory.received == []


def test_req07_the_internal_port_serves_machine_routes_without_authentication_as_before(db):
    assert internal().get('/work-items', HTTP_HOST='core:9100').status_code == 200
    assert internal().get('/decision-records', HTTP_HOST='core:9100').status_code == 200
    assert internal().get(f'/projects/{PROJECT}/mode', HTTP_HOST='core:9100').status_code == 200
    # Any port other than the published one is the internal port's behaviour,
    # including Django's test client's own default.
    assert Client().get('/work-items').status_code == 200


# --------------------------------------------------------------------------- REQ-08

HQ = 'hq.example.com'


def test_req08_with_the_hq_hostname_unlisted_its_admin_answers_400_and_other_paths_404(db):
    assert published().get('/django-admin/', HTTP_HOST=HQ).status_code == 400
    assert published().get(LOGIN, HTTP_HOST=HQ).status_code == 400
    assert refused_by_the_port_gate(published().get('/work-items', HTTP_HOST=HQ))
    assert refused_by_the_port_gate(published().post('/webhooks/jira', HTTP_HOST=HQ))


def test_req08_with_it_listed_an_unauthenticated_admin_request_leads_to_the_login_never_djangos_own(db, settings):
    settings.ALLOWED_HOSTS = proxy_settings.allowed_hosts([f'https://{HQ}'])
    response = published().get('/django-admin/', HTTP_HOST=HQ)
    assert response.status_code == 302
    assert urlsplit(response['Location']).path == '/django-admin/login/'
    final = published().get('/django-admin/', HTTP_HOST=HQ, follow=True)
    assert final.request['PATH_INFO'] == LOGIN
    assert b'id="login-form"' not in final.content
    assert b'name="login"' in final.content and b'name="password"' in final.content
    assert published().get('/work-items', HTTP_HOST=HQ).status_code == 404


# --------------------------------------------------------------------------- one real gunicorn, two listeners

GUNICORN_HOST = '127.0.0.9'   # Core's listeners, on a loopback address of their own
PROXY_SOURCE = '127.0.0.10'   # the reverse proxy, calling from its own address
ORIGIN = 'https://vertair.example.com'


def _free_port(host) -> int:
    with socket.socket() as sock:
        sock.bind((host, 0))
        return sock.getsockname()[1]


@pytest.fixture
def two_listeners(transactional_db, tmp_path):
    """Core's gunicorn command as docker-compose.yml runs it, with its two
    listeners: an internal port and the published container port, on a
    loopback address of their own. The settings come from the environment, as
    derive-env.sh writes them."""
    internal_port = _free_port(GUNICORN_HOST)
    env = dict(os.environ)
    env.update({'PGDATABASE': connection.settings_dict['NAME'], 'CORE_PUBLIC_ORIGINS': ORIGIN,
                'CORE_TRUSTED_PROXIES': PROXY_SOURCE})
    log = (tmp_path / 'gunicorn.log').open('w')
    proc = subprocess.Popen(
        [sys.executable, '-m', 'gunicorn', 'core.wsgi:application',
         '--bind', f'{GUNICORN_HOST}:{internal_port}', '--bind', f'{GUNICORN_HOST}:{PUBLISHED}',
         '--workers', '1', '--worker-class', 'gthread', '--threads', '4'],
        cwd=str(CORE_DIR), env=env, stdout=subprocess.DEVNULL, stderr=log)
    try:
        for port in (internal_port, int(PUBLISHED)):
            deadline = time.monotonic() + 60
            while True:
                assert proc.poll() is None, (tmp_path / 'gunicorn.log').read_text()
                try:
                    with socket.create_connection((GUNICORN_HOST, port), timeout=1):
                        break
                except OSError:
                    assert time.monotonic() < deadline, f'gunicorn on {port} did not start'
                    time.sleep(0.2)
        yield internal_port
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=20)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait()
        log.close()


class Caller:
    """A minimal HTTP client that calls Core from a chosen address, sends the
    request line exactly as given, and keeps cookies as a proxy passes them."""

    def __init__(self, source: str):
        self.source, self.cookies, self.secure = source, {}, {}

    def request(self, port, method, path, *, host, headers=None, form=None):
        import http.client
        conn = http.client.HTTPConnection(GUNICORN_HOST, port, timeout=30, source_address=(self.source, 0))
        sent = {'Host': host, **(headers or {})}
        if self.cookies:
            sent['Cookie'] = '; '.join(f'{k}={v}' for k, v in self.cookies.items())
        body = None
        if form is not None:
            body = urlencode(form)
            sent['Content-Type'] = 'application/x-www-form-urlencoded'
            sent['Content-Length'] = str(len(body.encode()))
        conn.putrequest(method, path, skip_host=True, skip_accept_encoding=True)
        for key, value in sent.items():
            conn.putheader(key, value)
        conn.endheaders(body.encode() if body else None)
        response = conn.getresponse()
        content = response.read()
        for header in response.headers.get_all('Set-Cookie') or []:
            for name, morsel in SimpleCookie(header).items():
                self.cookies[name] = morsel.value
                self.secure[name] = bool(morsel['secure'])
        conn.close()
        return response.status, response.headers, content


def test_req07_the_port_is_read_from_the_listening_socket_never_from_a_header(two_listeners):
    internal_port = two_listeners
    caller = Caller('127.0.0.1')
    for host in ('core:9100', f'127.0.0.1:{internal_port}', 'localhost'):
        status, _, _ = caller.request(int(PUBLISHED), 'GET', '/work-items', host=host)
        assert status == 404, host
        status, _, _ = caller.request(internal_port, 'GET', '/work-items', host=host)
        assert status == 200, host
    # The request line is sent as written; the server decodes it once, and the
    # gate and Django's routing judge the same decoded path.
    for raw in ('/%77ork-items', '/work%2Ditems', '/django-admin/%2E%2E/work-items', '/api/..%2Fwork-items',
                '//work-items', '/work-items?x=/api/'):
        status, _, content = caller.request(int(PUBLISHED), 'GET', raw, host='core:9100')
        assert status in (302, 401, 404), (raw, status)
        assert b'"items"' not in content, raw
    status, _, _ = caller.request(int(PUBLISHED), 'GET', '/health', host='evil.example')
    assert status == 400
    status, _, _ = caller.request(internal_port, 'GET', '/health', host='evil.example')
    assert status == 400


def _code_for(secret):
    # A code early enough in its 30-second step to be checked in the same step.
    if time.time() % 30 > 25:
        time.sleep(30 - time.time() % 30 + 0.5)
    return totp(secret, time.time())


def test_req05_a_login_through_the_https_name_succeeds_with_secure_cookies(two_listeners):
    """REQ-05's second check and AC-V9.1-01, as far as one machine can make
    them: the proxy's own address is listed, it passes the browser's Host and
    Origin, and says the request was HTTPS. Django checks the CSRF token and the
    origin of every POST."""
    secret = give_second_factor(make_user())
    proxy = Caller(PROXY_SOURCE)
    forwarded = {'X-Forwarded-For': '203.0.113.5', 'X-Forwarded-Proto': 'https'}
    port = int(PUBLISHED)

    status, _, page = proxy.request(port, 'GET', LOGIN, host='vertair.example.com', headers=forwarded)
    assert status == 200, page
    assert proxy.secure['csrftoken'] is True
    token = re.search(rb'name="csrfmiddlewaretoken" value="([^"]+)"', page).group(1).decode()

    posting = {**forwarded, 'Origin': ORIGIN, 'Referer': ORIGIN + LOGIN}
    status, headers, _ = proxy.request(port, 'POST', LOGIN, host='vertair.example.com', headers=posting,
                                       form={'csrfmiddlewaretoken': token, 'login': 'ada', 'password': PASSWORD})
    assert status == 302 and headers['Location'].startswith(AUTHENTICATE), (status, _)
    status, _, page = proxy.request(port, 'GET', headers['Location'], host='vertair.example.com', headers=forwarded)
    token = re.search(rb'name="csrfmiddlewaretoken" value="([^"]+)"', page).group(1).decode()
    status, headers, _ = proxy.request(port, 'POST', AUTHENTICATE, host='vertair.example.com', headers=posting,
                                       form={'csrfmiddlewaretoken': token, 'code': _code_for(secret)})
    assert status == 302, status
    assert proxy.secure['sessionid'] is True

    status, _, page = proxy.request(port, 'GET', '/django-admin/', host='vertair.example.com', headers=forwarded)
    assert status == 200 and b'Site administration' in page
    status, _, body = proxy.request(port, 'GET', '/api/me', host='vertair.example.com', headers=forwarded)
    assert status == 200, body

