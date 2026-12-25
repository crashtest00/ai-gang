"""
Login and Remote Access REQ-01 … REQ-04: Core's one login (django-allauth at
/accounts/), the second factor every person needs, regaining access from the
host, and the per-client limit on failed logins.

Every check goes through Core's real HTTP routes and middleware with Django's
test client, which sets the client address (``REMOTE_ADDR``) per client, or,
for the count shared by two server processes, through two real gunicorn
processes over HTTP. Authenticator codes are computed here from the secret,
independently of allauth, and allauth's clock is set per test so a code can
be given for the step a test names.
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import html
import http.client
import os
import re
import socket
import struct
import subprocess
import sys
import time
from http.cookies import SimpleCookie
from pathlib import Path
from types import SimpleNamespace
from urllib.parse import urlencode, urlsplit

import pytest
from django.contrib import admin
from django.contrib.auth import get_user_model
from django.contrib.sessions.models import Session
from django.core.cache import cache
from django.core.management import CommandError, call_command
from django.db import connection
from django.test import Client
from django.urls import URLPattern, URLResolver

from allauth.mfa.models import Authenticator
from tests.artifacts_support import give_second_factor
from tests.test_library_access_support import bearer, issue

CORE_DIR = Path(__file__).resolve().parents[1]
LOGIN = '/accounts/login/'
LOGOUT = '/accounts/logout/'
AUTHENTICATE = '/accounts/2fa/authenticate/'
ENROL = '/accounts/2fa/totp/activate/'
RECOVERY_CODES = '/accounts/2fa/recovery-codes/'
REAUTHENTICATE = '/accounts/reauthenticate/'
PASSWORD = 'pw-correct-horse-1'

# REQ-01's table: the only paths Core serves under /accounts/.
SERVED_ACCOUNT_PATHS = [
    'login/', 'logout/', 'inactive/', 'reauthenticate/', '2fa/reauthenticate/', 'password/change/', '2fa/',
    '2fa/authenticate/', '2fa/totp/activate/', '2fa/totp/deactivate/', '2fa/recovery-codes/',
    '2fa/recovery-codes/generate/', '2fa/recovery-codes/download/',
]


# --------------------------------------------------------------------------- support

def totp(secret: str, at: float) -> str:
    """RFC 6238's six-digit code for ``secret`` at time ``at`` (30-second
    steps, HMAC-SHA-1), computed here rather than by allauth."""
    key = base64.b32decode(secret, casefold=True)
    digest = hmac.new(key, struct.pack('>Q', int(at) // 30), hashlib.sha1).digest()
    offset = digest[-1] & 0x0F
    value = struct.unpack('>I', digest[offset:offset + 4])[0] & 0x7FFFFFFF
    return f'{value % 1_000_000:06d}'


@pytest.fixture
def clock(monkeypatch):
    """allauth's TOTP clock, set by the test. Each test starts at a fresh
    30-second step and moves on with ``clock.step()``; a code is accepted
    once per step (allauth's used-code record)."""
    from allauth.mfa.totp.internal import auth as totp_auth
    state = SimpleNamespace(now=(time.time() // 30) * 30 + 1)
    state.step = lambda: setattr(state, 'now', state.now + 30)
    monkeypatch.setattr(totp_auth, 'time', SimpleNamespace(time=lambda: state.now))
    return state


def make_user(username='ada', *, staff=True, superuser=True, email=True):
    User = get_user_model()
    return User.objects.create_user(username, f'{username}@example.com' if email else '', PASSWORD,
                                    is_staff=staff, is_superuser=superuser)


def client_at(address: str) -> Client:
    return Client(REMOTE_ADDR=address)


def post_password(client: Client, username='ada', password=PASSWORD):
    return client.post(LOGIN, {'login': username, 'password': password})


def post_code(client: Client, code: str):
    return client.post(AUTHENTICATE, {'code': code})


def logged_in(client: Client) -> bool:
    return client.get('/api/me').status_code == 200


def assert_refused_as_limited(response):
    assert response.status_code == 200, response
    assert b'Too many failed login attempts' in response.content


def enrolment_secret(page: bytes) -> str:
    """The secret the activation page shows, from the input whose id is
    ``authenticator_secret`` (Management's agent reads the same input)."""
    tag = re.search(rb'<input[^>]*id="authenticator_secret"[^>]*>', page)
    assert tag, page
    return re.search(rb'value="([A-Z2-7=]+)"', tag.group(0)).group(1).decode()


def open_enrolment(client: Client, password=PASSWORD):
    """The activation page, as a person reaches it after logging in.
    allauth asks for the password again before a second factor is added
    (its ``reauthenticate/`` page, in REQ-01's table), even straight after a
    login; then the page shows the secret."""
    page = client.get(ENROL)
    assert page.status_code == 302, page
    assert urlsplit(page['Location']).path == REAUTHENTICATE
    confirmed = client.post(page['Location'], {'password': password})
    assert confirmed.status_code == 302 and confirmed['Location'] == ENROL, confirmed
    page = client.get(ENROL)
    assert page.status_code == 200, page
    return page


def enrol(client: Client, clock) -> tuple[str, list[str]]:
    """Enrol through the activation page, as a person does; returns the
    secret and the recovery codes the page that follows shows."""
    page = open_enrolment(client)
    secret = enrolment_secret(page.content)
    response = client.post(ENROL, {'code': totp(secret, clock.now)})
    assert response.status_code == 302 and response['Location'] == RECOVERY_CODES, response
    codes_page = client.get(RECOVERY_CODES)
    assert codes_page.status_code == 200
    textarea = re.search(rb'<textarea[^>]*id="recovery_codes"[^>]*>(.*?)</textarea>', codes_page.content, re.S)
    assert textarea, codes_page.content
    codes = html.unescape(textarea.group(1).decode()).split()
    assert len(codes) == 10
    return secret, codes


# --------------------------------------------------------------------------- REQ-01

def test_req01_the_admin_login_redirects_to_accounts_login_and_a_login_there_reaches_the_admin(db, clock):
    secret = give_second_factor(make_user())
    client = client_at('10.1.0.1')
    response = client.get('/django-admin/login/')
    assert response.status_code == 302
    assert urlsplit(response['Location']).path == LOGIN
    next_url = re.search(r'next=([^&]+)', response['Location']).group(1)

    login_page = client.get(response['Location'])
    assert login_page.status_code == 200
    assert b'name="login"' in login_page.content and b'name="password"' in login_page.content

    response = client.post(LOGIN + '?next=' + next_url, {'login': 'ada', 'password': PASSWORD})
    assert response.status_code == 302 and response['Location'].startswith(AUTHENTICATE)
    response = client.post(response['Location'], {'code': totp(secret, clock.now)})
    assert response.status_code == 302
    final = client.get(response['Location'], follow=True)
    assert final.status_code == 200
    assert final.request['PATH_INFO'] == '/django-admin/'
    assert b'Site administration' in final.content


def test_req01_a_login_with_no_next_address_opens_vertairs_page_not_the_admin(db, clock, settings):
    # BF-085: the login page opened directly, with no `next`, used to land
    # in Django's admin after the second factor.
    secret = give_second_factor(make_user())
    client = client_at('10.1.0.2')
    response = post_password(client)
    assert response.status_code == 302 and response['Location'].startswith(AUTHENTICATE), response
    response = post_code(client, totp(secret, clock.now))
    assert response.status_code == 302 and response['Location'] == '/', response
    # The page's files may not be built in this checkout.
    settings.STORAGES = {**settings.STORAGES,
                         'staticfiles': {'BACKEND': 'django.contrib.staticfiles.storage.StaticFilesStorage'}}
    final = client.get(response['Location'])
    assert final.status_code == 200
    assert b'Site administration' not in final.content


def test_req01_djangos_own_login_form_is_never_served(db):
    for path in ('/django-admin/login/', '/django-admin/', '/django-admin/artifacts/artifact/'):
        response = Client().get(path, follow=True)
        assert response.request['PATH_INFO'] == LOGIN, path
        assert b'id="login-form"' not in response.content  # Django admin's own form


def test_req01_the_api_401_points_at_accounts_login(db):
    response = Client().get('/api/me')
    assert response.status_code == 401
    assert response.json()['login'] == LOGIN


def test_req01_signup_email_and_password_reset_answer_404_and_the_login_page_links_to_none(db):
    for path in ('/accounts/signup/', '/accounts/email/', '/accounts/password/reset/'):
        assert Client().get(path).status_code == 404, path
        assert Client().post(path, {'email': 'x@example.com'}).status_code == 404, path
    page = Client().get(LOGIN)
    assert page.status_code == 200
    content = page.content.lower()
    for needle in (b'signup', b'sign up', b'/email/', b'password/reset', b'forgot', b'href="none"'):
        assert needle not in content, needle


def _allauth_paths(patterns, prefix=''):
    """Every concrete path allauth's own URL configuration serves, with each
    variable part filled in."""
    for entry in patterns:
        if isinstance(entry, URLResolver):
            yield from _allauth_paths(entry.url_patterns, prefix + str(entry.pattern))
        elif isinstance(entry, URLPattern):
            route = str(entry.pattern).lstrip('^').rstrip('$')
            route = re.sub(r'<[^>]+>', 'x1', route)
            route = re.sub(r'\(\?P<[^>]+>[^)]*\)', 'x1', route)
            yield prefix + route


def test_req01_every_other_path_allauth_serves_answers_404_on_core(db):
    import allauth.urls
    others = sorted(set(_allauth_paths(allauth.urls.urlpatterns)) - set(SERVED_ACCOUNT_PATHS))
    assert 'signup/' in others and 'password/reset/' in others and 'email/' in others
    user = make_user()
    give_second_factor(user)
    person = Client()
    person.force_login(user)
    for path in others:
        for client in (Client(), person):
            assert client.get('/accounts/' + path).status_code == 404, path
            assert client.post('/accounts/' + path).status_code == 404, path


def test_req01_the_served_account_paths_answer(db):
    for path in SERVED_ACCOUNT_PATHS:
        assert Client().get('/accounts/' + path).status_code != 404, path


def test_req01_cores_account_routes_are_exactly_req01s_table():
    """Every route Core lists under /accounts/ is in REQ-01's table, and every
    path in the table is listed, whatever allauth's settings enable."""
    import access.urls
    routes = [str(entry.pattern) for entry in access.urls.urlpatterns]
    assert len(routes) == len(set(routes))
    assert set(routes) == set(SERVED_ACCOUNT_PATHS)
    assert len(SERVED_ACCOUNT_PATHS) == 13


# The pages of REQ-01's table no other test fetches as a logged-in person.
# allauth asks for the password again before a sensitive change, even straight
# after a login (only a confirmation on its reauthenticate/ page counts): the
# deactivate page first redirects there, then renders, and the confirmation
# then also covers the generate page, which renders at once.
RENDERED_AT_ONCE = ['inactive/', '2fa/reauthenticate/']


def test_req01_the_remaining_served_pages_render_for_an_enrolled_logged_in_person(db, clock):
    secret = give_second_factor(make_user())
    client = client_at('10.1.0.7')
    response = post_password(client)
    assert response.status_code == 302 and response['Location'].startswith(AUTHENTICATE), response
    assert post_code(client, totp(secret, clock.now)).status_code == 302
    assert logged_in(client)
    for path in RENDERED_AT_ONCE:
        assert client.get('/accounts/' + path).status_code == 200, path
    path = '2fa/totp/deactivate/'
    page = client.get('/accounts/' + path)
    assert page.status_code == 302, page
    assert urlsplit(page['Location']).path == REAUTHENTICATE, page['Location']
    confirmed = client.post(page['Location'], {'password': PASSWORD})
    assert confirmed.status_code == 302 and confirmed['Location'] == '/accounts/' + path, confirmed
    assert client.get('/accounts/' + path).status_code == 200
    assert client.get('/accounts/2fa/recovery-codes/generate/').status_code == 200


def test_req01_root_serves_the_uis_page_not_a_redirect(db):
    # UI Core Views REQ-01 replaces the redirect to the admin with the UI's
    # page; logged out, that page is the one link to log in (REQ-02 there).
    response = Client().get('/')
    assert response.status_code == 200 and b'href="/accounts/login/?next=%2F"' in response.content


# --------------------------------------------------------------------------- REQ-02

def test_req02_a_fresh_admin_logs_in_and_is_sent_to_enrolment(db):
    get_user_model().objects.create_superuser('root', 'root@example.com', PASSWORD)
    client = client_at('10.2.0.1')
    response = post_password(client, 'root')
    assert response.status_code == 302
    landing = client.get(response['Location'])
    assert landing.status_code == 302 and landing['Location'] == ENROL

    # Before enrolling, the admin is closed and the API refuses with `enrol`.
    response = client.get('/django-admin/')
    assert response.status_code == 302 and response['Location'] == ENROL
    response = client.get('/api/me')
    assert response.status_code == 403
    assert response.json()['enrol'] == ENROL

    # The activation page shows the secret in the input Management's agent reads.
    page = open_enrolment(client)
    assert enrolment_secret(page.content)
    assert b'name="code"' in page.content


def test_req02_after_enrolling_the_password_alone_leaves_the_admin_closed(db, clock):
    make_user()
    client = client_at('10.2.0.2')
    assert post_password(client).status_code == 302
    secret, _codes = enrol(client, clock)
    assert client.get('/django-admin/').status_code == 200
    assert client.post(LOGOUT).status_code == 302
    assert client.get('/django-admin/').status_code == 302

    clock.step()
    response = post_password(client)
    assert response.status_code == 302 and response['Location'].startswith(AUTHENTICATE)
    closed = client.get('/django-admin/')
    assert closed.status_code == 302 and urlsplit(closed['Location']).path in ('/django-admin/login/', LOGIN)
    assert client.get('/api/me').status_code == 401

    response = post_code(client, totp(secret, clock.now))
    assert response.status_code == 302
    assert client.get('/django-admin/').status_code == 200
    assert logged_in(client)


def test_req02_a_recovery_code_logs_in_once(db, clock):
    make_user()
    client = client_at('10.2.0.3')
    post_password(client)
    _secret, codes = enrol(client, clock)
    client.post(LOGOUT)

    post_password(client)
    assert post_code(client, codes[0]).status_code == 302
    assert logged_in(client)
    client.post(LOGOUT)

    post_password(client)
    response = post_code(client, codes[0])
    assert response.status_code == 200  # the form again, with its error
    assert not logged_in(client)
    assert post_code(client, codes[1]).status_code == 302
    assert logged_in(client)


def _unenrolled_session(address='10.2.0.4') -> Client:
    make_user()
    client = client_at(address)
    assert post_password(client).status_code == 302
    return client


def test_req02_an_unenrolled_session_reaches_only_the_account_pages_static_files_and_health(db):
    client = _unenrolled_session()
    assert client.get('/health').status_code == 200
    assert client.get('/static/admin/css/base.css').status_code == 200
    for path in ('/accounts/2fa/', ENROL, '/accounts/password/change/'):
        response = client.get(path)
        assert response.status_code in (200, 302), path
        assert response.get('Location') != ENROL, path
    # The rule lets the recovery-codes page through too; allauth's own view
    # answers 404 there until the person has recovery codes, which come with
    # enrolment. It is not the rule's 403 or its redirect to enrolment.
    response = client.get(RECOVERY_CODES)
    assert response.status_code == 404
    assert response.get('Location') is None
    assert response.get('Content-Type', '').startswith('text/html')
    assert client.get('/accounts/signup/').status_code == 404

    # Pages are redirected to enrolment.
    for path in ('/', '/django-admin/', '/django-admin/auth/user/'):
        response = client.get(path)
        assert response.status_code == 302 and response['Location'] == ENROL, path
    # Every other route answers 403 with `enrol`, whatever its method.
    for method, path in (('get', '/api/documents'), ('get', '/work-items'), ('get', '/decision-records'),
                         ('post', '/assertions'), ('post', '/api/merge'), ('get', '/api/nowhere')):
        response = getattr(client, method)(path)
        assert response.status_code == 403, path
        assert response.json()['enrol'] == ENROL, path


def test_req02_an_agents_bearer_token_is_not_subject_to_the_rule(db):
    """The agent's own calls (``POST /api/merge`` among them) are covered
    end to end by test_library_app_git.py; here, what the rule does with a
    token."""
    agent = issue()
    # No session: the rule does not apply, and the library answers as before.
    before = Client().get('/api/documents', headers=bearer(agent.token))
    assert 'enrol' not in before.json()
    # A session without a second factor, with the agent's live token: the
    # token authenticates the call, so the rule does not apply either.
    client = _unenrolled_session()
    response = client.get('/api/documents', headers=bearer(agent.token))
    assert (response.status_code, response.json()) == (before.status_code, before.json())
    # A bearer header that authenticates nothing does not spare the session.
    response = client.get('/api/documents', headers=bearer('not-a-live-token'))
    assert response.status_code == 403 and response.json()['enrol'] == ENROL


# --------------------------------------------------------------------------- REQ-03

def test_req03_clear_second_factor_ends_the_session_and_the_next_login_enrols(db, clock):
    user = make_user()
    client = client_at('10.3.0.1')
    post_password(client)
    enrol(client, clock)
    assert logged_in(client)
    other = Client()
    other.force_login(user)  # a second open session of the same person
    assert Authenticator.objects.filter(user=user).count() == 2  # the app and the recovery codes

    call_command('clear_second_factor', 'ada')

    assert Authenticator.objects.filter(user=user).count() == 0
    assert client.get('/api/me').status_code == 401
    assert other.get('/api/me').status_code == 401
    response = post_password(client)
    assert response.status_code == 302
    assert client.get(response['Location'])['Location'] == ENROL


def _manage(*args, env_extra=None):
    env = dict(os.environ)
    env['PGDATABASE'] = connection.settings_dict['NAME']
    env.update(env_extra or {})
    return subprocess.run([sys.executable, 'manage.py', *args], cwd=str(CORE_DIR), env=env,
                          capture_output=True, text=True, timeout=120)


def test_req03_the_commands_exit_non_zero_on_a_bad_argument(transactional_db):
    result = _manage('clear_second_factor', 'nobody-by-this-name')
    assert result.returncode != 0
    assert 'nobody-by-this-name' in result.stderr
    for bad in ('not-an-address', '10.0.0.300', '10.0.0.1:443', ''):
        result = _manage('clear_login_limit', bad)
        assert result.returncode != 0, bad
    with pytest.raises(CommandError):
        call_command('clear_second_factor', 'nobody-by-this-name')
    with pytest.raises(CommandError):
        call_command('clear_login_limit', 'not-an-address')


def _fail_five_times(client, username='ada'):
    for _ in range(5):
        response = post_password(client, username, 'wrong-password')
        assert response.status_code == 200
        assert b'Too many failed login attempts' not in response.content


@pytest.mark.parametrize('failing, cleared', [
    ('10.3.0.9', '10.3.0.9'),
    ('2001:db8:3::1', '2001:db8:3::abcd'),          # same /64: allauth keys IPv6 by its network prefix
    ('::ffff:10.3.0.10', '10.3.0.10'),               # an IPv4-mapped address counts as IPv4
])
def test_req03_clear_login_limit_lets_that_client_log_in_at_once(db, failing, cleared):
    make_user()
    client = client_at(failing)
    _fail_five_times(client)
    assert_refused_as_limited(post_password(client))

    call_command('clear_login_limit', cleared)

    response = post_password(client)
    assert response.status_code == 302


def _login_failed_lock_key(address: str) -> str:
    """The key of the lock allauth takes around ``address``'s failed-login
    count, derived through allauth's own ``get_cache_key``."""
    from django.http import HttpRequest
    from allauth.core.internal import ratelimit as allauth_ratelimit
    request = HttpRequest()
    request.method = 'POST'
    request.META['REMOTE_ADDR'] = address
    (rate,) = allauth_ratelimit.get_rates(app='allauth.account', action='login_failed')
    cache_key = allauth_ratelimit.get_cache_key(request, app='allauth.account', action='login_failed', rate=rate)
    return f'{cache_key}:lock'


def test_req03_clear_login_limit_fails_while_the_counts_lock_is_held_and_clears_once_it_is_free(db):
    make_user()
    address = '10.3.0.11'
    client = client_at(address)
    _fail_five_times(client)
    assert_refused_as_limited(post_password(client))
    lock = _login_failed_lock_key(address)
    assert cache.add(lock, True, timeout=60)
    try:
        result = _manage('clear_login_limit', address)
        assert result.returncode != 0, result.stdout
        assert address in result.stderr and 'run the command again' in result.stderr, result.stderr
        assert 'cleared the failed-login count' not in result.stdout
        with pytest.raises(CommandError, match=address):
            call_command('clear_login_limit', address)
    finally:
        cache.delete(lock)
    # The count stands.
    assert_refused_as_limited(post_password(client))

    result = _manage('clear_login_limit', address)
    assert result.returncode == 0, result.stderr
    assert f'cleared the failed-login count of {address}' in result.stdout
    assert post_password(client).status_code == 302


def test_req03_the_host_commands_restore_an_administrators_login_with_no_wait(db, clock, monkeypatch):
    """REQ-03's third check, in-process: an enrolled administrator, a client
    at its limit, and only the host commands."""
    make_user('boss')
    client = client_at('10.3.0.20')
    post_password(client, 'boss')
    enrol(client, clock)
    client.post(LOGOUT)
    _fail_five_times(client, 'boss')
    assert_refused_as_limited(post_password(client, 'boss'))

    from django.contrib.auth.management.commands import changepassword
    monkeypatch.setattr(changepassword.getpass, 'getpass', lambda prompt='': 'a-new-Passw0rd-9')
    call_command('changepassword', 'boss')
    call_command('clear_second_factor', 'boss')
    call_command('clear_login_limit', '10.3.0.20')

    response = post_password(client, 'boss', 'a-new-Passw0rd-9')
    assert response.status_code == 302
    assert client.get(response['Location'])['Location'] == ENROL


def test_req03_the_admin_has_no_page_for_authenticators(db):
    assert Authenticator not in admin.site._registry
    user = make_user()
    give_second_factor(user)
    client = Client()
    client.force_login(user)
    index = client.get('/django-admin/')
    assert index.status_code == 200
    assert b'uthenticator' not in index.content
    for path in ('/django-admin/mfa/', '/django-admin/mfa/authenticator/', '/django-admin/mfa/authenticator/1/change/'):
        assert client.get(path).status_code == 404, path


# --------------------------------------------------------------------------- REQ-04

def test_req04_wrong_codes_count_and_a_right_code_after_five_is_refused(db, clock):
    user = make_user()
    secret = give_second_factor(user)
    client = client_at('10.4.0.1')
    assert post_password(client).status_code == 302
    for _ in range(5):
        assert post_code(client, '000000' if totp(secret, clock.now) != '000000' else '111111').status_code == 200
    response = post_code(client, totp(secret, clock.now))
    assert response.status_code == 200
    assert not logged_in(client)
    # Another client is not held back.
    other = client_at('10.4.0.2')
    assert post_password(other).status_code == 302
    assert post_code(other, totp(secret, clock.now)).status_code == 302
    assert logged_in(other)


def test_req04_a_right_password_alone_does_not_clear_the_count(db):
    make_user()
    client = client_at('10.4.0.3')
    for _ in range(4):
        post_password(client, password='wrong')
    assert post_password(client).status_code == 302  # the right password: not counted, nothing cleared
    client.post(LOGOUT)
    post_password(client, password='wrong')          # the fifth failure
    assert_refused_as_limited(post_password(client))


def test_req04_a_right_code_clears_that_clients_count(db, clock):
    secret = give_second_factor(make_user())
    client = client_at('10.4.0.4')
    for _ in range(4):
        post_password(client, password='wrong')
    post_password(client)
    assert post_code(client, totp(secret, clock.now)).status_code == 302
    client.post(LOGOUT)
    for _ in range(4):
        response = post_password(client, password='wrong')
        assert b'Too many failed login attempts' not in response.content
    response = post_password(client)
    assert response.status_code == 302 and response['Location'].startswith(AUTHENTICATE)


def test_req04_clearing_djangos_cache_leaves_cores_streams_in_place(db):
    """The stream is written and read through Core's own Redis client
    (``workitems.redis_client``, on ``settings.REDIS_URL``), so this fails if
    the login counts and Core's streams ever share a logical database."""
    from django.conf import settings
    from workitems import redis_client as core_redis
    streams = core_redis.new_client()
    stream = f'vertair:v91-login-test:events:{os.getpid()}'
    streams.delete(stream)
    try:
        streams.xadd(stream, {'k': 'v'})
        cache.set('v91-probe', 'x')
        assert cache.get('v91-probe') == 'x'
        location = settings.CACHES['default']['LOCATION']
        assert urlsplit(location).path == f'/{settings.LOGIN_COUNTS_REDIS_DB}'
        assert streams.connection_pool.connection_kwargs.get('db', 0) != settings.LOGIN_COUNTS_REDIS_DB

        cache.clear()

        assert cache.get('v91-probe') is None
        assert streams.xlen(stream) == 1
    finally:
        streams.delete(stream)
        streams.close()


def _closed_port() -> int:
    with socket.socket() as sock:
        sock.bind(('127.0.0.1', 0))
        return sock.getsockname()[1]


@pytest.fixture
def counts_unreachable(settings):
    """Points the login counts at a Redis that is not there. Returns a
    callable, so a test can do part of a login first."""
    def cut():
        settings.CACHES = {'default': {
            'BACKEND': 'django.core.cache.backends.redis.RedisCache',
            'LOCATION': f'redis://127.0.0.1:{_closed_port()}/1',
            'OPTIONS': {'socket_connect_timeout': 1, 'socket_timeout': 1},
        }}
    return cut


def test_req04_with_the_counts_unreachable_a_right_password_answers_503_and_no_session(db, counts_unreachable):
    make_user()
    counts_unreachable()
    client = client_at('10.4.0.5')
    sessions_before = Session.objects.count()
    response = post_password(client)
    assert response.status_code == 503
    assert 'sessionid' not in response.cookies
    assert Session.objects.count() == sessions_before
    assert not logged_in(client)


def test_req04_a_code_posted_after_the_counts_became_unreachable_answers_503(db, clock, counts_unreachable):
    secret = give_second_factor(make_user())
    client = client_at('10.4.0.6')
    assert post_password(client).status_code == 302
    counts_unreachable()
    response = post_code(client, totp(secret, clock.now))
    assert response.status_code == 503
    assert not logged_in(client)


@pytest.mark.parametrize('path', [LOGIN, '/accounts/reauthenticate/', '/accounts/password/change/', AUTHENTICATE,
                                  '/accounts/2fa/reauthenticate/', ENROL])
def test_req04_every_counted_post_answers_503_with_the_counts_unreachable(db, counts_unreachable, path):
    user = make_user()
    give_second_factor(user)
    anonymous, person = Client(), Client()
    person.force_login(user)
    counts_unreachable()
    for client in (anonymous, person):
        assert client.post(path, {'password': PASSWORD, 'code': '123456'}).status_code == 503, path


def test_req04_the_503_also_covers_a_count_lost_while_the_view_runs(db, monkeypatch):
    """The check before the view can pass and the store still fail inside
    it; that request answers 503 too."""
    from redis.exceptions import ConnectionError as RedisConnectionError
    from access import middleware
    make_user()
    monkeypatch.setattr(middleware.cache, 'get', lambda *a, **k: None)  # the check before the view passes

    def lost(*args, **kwargs):
        raise RedisConnectionError('lost')
    monkeypatch.setattr(cache, 'add', lost)
    response = post_password(client_at('10.4.0.7'))
    assert response.status_code == 503


# ----- two server processes share the count (REQ-04's first and second checks)

class Browser:
    """A minimal HTTP client that calls from a chosen loopback address, so
    two clients on this machine reach the server as two client addresses."""

    def __init__(self, port: int, source: str):
        self.port, self.source, self.cookies = port, source, {}

    def request(self, method, path, form=None, port=None):
        conn = http.client.HTTPConnection('127.0.0.1', port or self.port, timeout=30,
                                          source_address=(self.source, 0))
        headers = {'Host': f'127.0.0.1:{port or self.port}'}
        if self.cookies:
            headers['Cookie'] = '; '.join(f'{k}={v}' for k, v in self.cookies.items())
        body = None
        if form is not None:
            body = urlencode(form)
            headers['Content-Type'] = 'application/x-www-form-urlencoded'
            headers['Referer'] = f'http://127.0.0.1:{port or self.port}{path}'
        conn.request(method, path, body=body, headers=headers)
        response = conn.getresponse()
        content = response.read()
        for header in response.headers.get_all('Set-Cookie') or []:
            for name, morsel in SimpleCookie(header).items():
                self.cookies[name] = morsel.value
        conn.close()
        return response.status, response.headers, content

    def log_in(self, username, password, port=None):
        status, _, page = self.request('GET', LOGIN, port=port)
        assert status == 200, page
        token = re.search(rb'name="csrfmiddlewaretoken" value="([^"]+)"', page).group(1).decode()
        return self.request('POST', LOGIN, {'csrfmiddlewaretoken': token, 'login': username,
                                            'password': password}, port=port)


def _free_port() -> int:
    with socket.socket() as sock:
        sock.bind(('127.0.0.1', 0))
        return sock.getsockname()[1]


@pytest.fixture
def two_servers(transactional_db, tmp_path):
    """Two gunicorn processes serving Core, as the two workers do, on two
    ports, over the test database and the test Redis."""
    env = dict(os.environ)
    env['PGDATABASE'] = connection.settings_dict['NAME']
    procs, ports, logs = [], [], []
    for index in range(2):
        port = _free_port()
        log = (tmp_path / f'gunicorn-{index}.log').open('w')
        procs.append(subprocess.Popen(
            [sys.executable, '-m', 'gunicorn', 'core.wsgi:application', '--bind', f'127.0.0.1:{port}',
             '--workers', '1', '--worker-class', 'gthread', '--threads', '4'],
            cwd=str(CORE_DIR), env=env, stdout=subprocess.DEVNULL, stderr=log))
        ports.append(port)
        logs.append(log)
    try:
        for proc, port in zip(procs, ports):
            deadline = time.monotonic() + 60
            while True:
                assert proc.poll() is None, (tmp_path / 'gunicorn-0.log').read_text() + \
                    (tmp_path / 'gunicorn-1.log').read_text()
                try:
                    with socket.create_connection(('127.0.0.1', port), timeout=1):
                        break
                except OSError:
                    assert time.monotonic() < deadline, f'gunicorn on {port} did not start'
                    time.sleep(0.2)
        yield ports
    finally:
        for proc in procs:
            proc.terminate()
        for proc in procs:
            try:
                proc.wait(timeout=20)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait()
        for log in logs:
            log.close()


def test_req04_two_server_processes_share_one_clients_count_and_another_client_logs_in(two_servers):
    make_user()
    first, second = two_servers
    attacker = Browser(first, '127.0.0.2')
    for attempt in range(5):
        status, _, page = attacker.log_in('ada', 'wrong-password', port=(first, second)[attempt % 2])
        assert status == 200 and b'Too many failed login attempts' not in page, attempt

    # The sixth attempt, with the right password, is refused by either process.
    for port in (first, second):
        status, headers, page = attacker.log_in('ada', PASSWORD, port=port)
        assert status == 200, (status, headers)
        assert b'Too many failed login attempts' in page
        assert not any(cookie.startswith('sessionid=') for cookie in headers.get_all('Set-Cookie') or [])

    # At that moment a second client logs in as the same user.
    owner = Browser(second, '127.0.0.3')
    status, headers, _ = owner.log_in('ada', PASSWORD)
    assert status == 302, status
    assert 'sessionid' in owner.cookies
