"""
UI Core Views REQ-01 … REQ-03, Core's side: the UI's page at ``/``, on both
ports, behind v9.1's login.

Every check goes through Core's real request path: its middleware (the
published port's table and the second-factor rule), its URL configuration
and the page's view and template, with Django's test client setting the
listening port per request as gunicorn does.

The UI's built files are not committed; the image's build stage writes them
(``Dockerfile``). Core's manifest static storage refuses to name a file it
has not collected, so the tests that render the logged-in page name the
static files with Django's plain static storage instead (``ui_unbuilt``).
They then pass whether or not the UI has been built in this worktree. That
the image holds the built files, and names them through the manifest, is the
image check's (build brief §1, T2).
"""

from __future__ import annotations

import re

import pytest
from django.conf import settings as django_settings
from django.contrib.auth import get_user_model
from django.test import Client

from tests.artifacts_support import give_second_factor
from tests.test_library_app_support import csrf, person
from tests.test_v91_login import PASSWORD, clock, make_user, totp  # noqa: F401 (clock is a fixture)
from tests.test_v91_published_port import internal, published

LOGIN_LINK = '/accounts/login/?next=%2F'
AUTHENTICATE = '/accounts/2fa/authenticate/'
ENROL = '/accounts/2fa/totp/activate/'
LOGOUT = '/accounts/logout/'
# The page's icon, on both the logged-out and the logged-in page (REQ-01:
# "the page names its icon under /static/"). It is the UI's own, copied by
# its build into the built files, and named by its static path rather than
# through the manifest, so the logged-out page needs no built UI to render.
ICON = '/static/library/ui/icon.svg'
ICON_LINK = f'<link rel="icon" type="image/svg+xml" href="{ICON}">'


@pytest.fixture
def ui_unbuilt(settings):
    settings.STORAGES = {**settings.STORAGES,
                         'staticfiles': {'BACKEND': 'django.contrib.staticfiles.storage.StaticFilesStorage'}}


def on_port(client: Client, port_client):
    """``port_client`` carrying ``client``'s session cookie."""
    port_client.cookies = client.cookies
    return port_client


def assert_is_the_ui_page(response):
    assert response.status_code == 200, response
    body = response.content.decode()
    assert '<title>Vertair</title>' in body
    assert '<div id="root"></div>' in body
    assert '<script type="module" src="/static/library/ui/ui.js"></script>' in body
    assert '<link rel="stylesheet" href="/static/library/ui/ui.css">' in body
    assert ICON_LINK in body
    # The page names nothing outside Core's static files, and asks for no
    # password, code or name (REQ-01, REQ-02).
    assert all(url.startswith('/static/') for url in re.findall(r'(?:src|href)="([^"]*)"', body)), body
    assert '<input' not in body and '<form' not in body and 'password' not in body.lower()


def assert_is_the_login_link(response):
    assert response.status_code == 200, response
    body = response.content.decode()
    assert re.findall(r'<a [^>]*>', body) == [f'<a href="{LOGIN_LINK}">'], body
    assert re.findall(r'(?:src|href)="([^"]*)"', body) == [ICON, LOGIN_LINK], body
    assert ICON_LINK in body
    assert '<script' not in body and 'id="root"' not in body and '<input' not in body


# --------------------------------------------------------------------------- REQ-01, REQ-02: logged out

def test_req01_the_named_icon_is_one_the_uis_build_copies_into_its_built_files():
    # Vite copies ui/public/ into the build's output, library/static/library/ui/.
    assert (django_settings.BASE_DIR / 'ui' / 'public' / 'icon.svg').is_file()


def test_req02_logged_out_root_shows_only_the_link_to_log_in_on_either_port(db):
    for client in (internal(), published()):
        response = client.get('/')
        assert response.get('Location') is None
        assert_is_the_login_link(response)


def test_req02_following_the_link_and_logging_in_returns_the_person_to_root(db, clock, ui_unbuilt):
    secret = give_second_factor(make_user())
    client = Client()
    link = re.search(r'<a href="([^"]+)">', client.get('/').content.decode()).group(1)
    assert link == LOGIN_LINK
    assert client.get(link).status_code == 200
    response = client.post(link, {'login': 'ada', 'password': PASSWORD})
    assert response.status_code == 302 and response['Location'].startswith(AUTHENTICATE), response
    response = client.post(response['Location'], {'code': totp(secret, clock.now)})
    assert response.status_code == 302 and response['Location'] == '/', response
    assert_is_the_ui_page(client.get('/'))


# --------------------------------------------------------------------------- REQ-01: logged in

def test_req01_logged_in_root_serves_the_ui_page_on_either_port_and_does_not_redirect(db, ui_unbuilt):
    alice = person()
    for port_client in (internal(), published()):
        response = on_port(alice, port_client).get('/')
        assert response.get('Location') is None
        assert_is_the_ui_page(response)
        assert on_port(alice, port_client).head('/').status_code == 200


def test_req01_the_page_takes_only_get_and_head(db, ui_unbuilt):
    alice = on_port(person(), Client())  # CSRF unchecked, so the view itself answers.
    for method in ('post', 'put', 'patch', 'delete'):
        assert getattr(alice, method)('/').status_code == 405, method


def test_req02_a_person_without_the_library_permission_gets_the_page_and_the_ui_shows_the_refusal(db, ui_unbuilt):
    bob = person('bob', permitted=False)
    assert_is_the_ui_page(bob.get('/'))
    refusal = bob.get('/api/me')
    assert refusal.status_code == 403 and 'login' not in refusal.json() and 'enrol' not in refusal.json()


def test_req02_a_session_without_a_second_factor_is_sent_to_enrolment_not_the_page(db):
    # v9.1 REQ-02's rule, which runs before the page's view. The user is
    # logged in directly and deliberately has no second factor.
    user = get_user_model().objects.create_user('carol', 'carol@example.com', PASSWORD)
    for port_client in (internal(), published()):
        port_client.force_login(user)
        response = port_client.get('/')
        assert response.status_code == 302 and response['Location'] == ENROL


# --------------------------------------------------------------------------- REQ-03: logging out

def test_req03_logging_out_ends_the_session_and_root_shows_the_link_again(db, ui_unbuilt):
    alice = person()
    assert_is_the_ui_page(alice.get('/'))
    assert alice.post(LOGOUT, HTTP_X_CSRFTOKEN=csrf(alice)).status_code == 302
    assert alice.get('/api/me').status_code == 401
    assert_is_the_login_link(alice.get('/'))
