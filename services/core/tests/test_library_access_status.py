"""
v8.0 Agent Document Access REQ-12, the credential half: an agent's token on
Core's status call (Document Declarations REQ-05, ``POST
/artifacts/<id>/metadata``) records ``<agentId>:<sessionId>``; an ``actor``
in the body is ignored; the call may carry a type, set before the status in
one transaction. And REQ-11's rule as Core's status call applies it: CSRF
follows the authentication, not the header.
"""

from __future__ import annotations

import json

import pytest
from django.contrib.auth import get_user_model
from django.test import Client

from artifacts.models import LibraryCredential
from tests.artifacts_support import MARKDOWN_BYTES, admin_client, give_second_factor, upload
from tests.test_library_access_support import (  # noqa: F401 - library_env is a fixture
    AGENT, agent_client, issue, library_env, new_prd, record, status_call,
)


@pytest.fixture
def document(library_env):
    return upload(admin_client('uploader'), content=MARKDOWN_BYTES, filename='spec.md')


def test_an_agent_token_carrying_actor_alice_records_the_agent_and_its_session(document):
    issued = issue(AGENT)

    response = status_call(document.id, {'type': 'Feature Specification', 'governingPrd': new_prd(),
                                         'status': 'Draft', 'actor': 'alice',
                                         'sessionId': 'sess-7'}, token=issued.token)

    assert response.status_code == 200
    rec = record(document.id)
    assert (rec['documentType'], rec['status']) == ('Feature Specification', 'Draft')
    assert [(h['previousStatus'], h['newStatus'], h['actor']) for h in rec['statusHistory']] == [
        (None, 'Draft', f'{AGENT}:sess-7')]


def test_an_x_actor_header_is_ignored_too(document):
    issued = issue(AGENT)
    response = agent_client().post(
        f'/artifacts/{document.id}/metadata',
        data=json.dumps({'type': 'Major-version PRD', 'status': 'WIP', 'sessionId': 's1'}),
        content_type='application/json', headers={'Authorization': f'Bearer {issued.token}', 'X-Actor': 'alice'})
    assert response.status_code == 200
    assert record(document.id)['statusHistory'][-1]['actor'] == f'{AGENT}:s1'


def test_a_misspelled_status_is_refused_400_and_changes_nothing(document):
    issued = issue(AGENT)
    assert status_call(document.id, {'type': 'Feature Specification', 'governingPrd': new_prd(),
                                     'status': 'Draft', 'sessionId': 's1'},
                       token=issued.token).status_code == 200

    response = status_call(document.id, {'status': 'Ready for Audti', 'sessionId': 's1'}, token=issued.token)

    assert response.status_code == 400
    assert record(document.id)['status'] == 'Draft'


def test_an_invalid_type_is_refused_400_and_changes_nothing(document):
    issued = issue(AGENT)

    response = status_call(document.id, {'type': 'Memo', 'status': 'Draft', 'sessionId': 's1'}, token=issued.token)

    assert response.status_code == 400
    rec = record(document.id)
    assert (rec['documentType'], rec['status'], rec['statusHistory']) == (None, None, [])


def test_a_status_on_a_build_brief_or_an_untyped_document_is_refused_400(library_env):
    issued = issue(AGENT)
    client = admin_client('uploader')
    brief = upload(client, content=MARKDOWN_BYTES, filename='brief.md')
    untyped = upload(client, content=MARKDOWN_BYTES, filename='untyped.md')
    assert status_call(brief.id, {'type': 'Build Brief', 'sessionId': 's1'}, token=issued.token).status_code == 200

    assert status_call(brief.id, {'status': 'Draft', 'sessionId': 's1'}, token=issued.token).status_code == 400
    assert status_call(untyped.id, {'status': 'Draft', 'sessionId': 's1'}, token=issued.token).status_code == 400
    assert status_call(brief.id, {'type': 'Build Brief', 'status': 'Draft', 'sessionId': 's1'},
                       token=issued.token).status_code == 400

    assert record(brief.id)['status'] is None and record(untyped.id)['status'] is None
    assert record(untyped.id)['documentType'] is None


def test_a_type_alone_sets_the_type(document):
    """E-7: Core's status call with only a type sets the type."""
    issued = issue(AGENT)
    assert status_call(document.id, {'type': 'Test Plan', 'sessionId': 's1'}, token=issued.token).status_code == 200
    assert record(document.id)['documentType'] == 'Test Plan'


def test_an_agent_call_must_carry_its_session_id(document):
    issued = issue(AGENT)
    for body in ({'type': 'Test Plan'}, {'type': 'Test Plan', 'sessionId': ''}, {'type': 'Test Plan', 'sessionId': 3}):
        assert status_call(document.id, body, token=issued.token).status_code == 400
    assert record(document.id)['documentType'] is None


def test_without_a_session_or_a_token_a_status_set_naming_alice_is_401_and_changes_nothing(document):
    response = status_call(document.id, {'type': 'Feature Specification', 'governingPrd': new_prd(),
                                         'status': 'Draft', 'actor': 'alice'},
                           client=Client(enforce_csrf_checks=True))

    assert response.status_code == 401
    assert record(document.id)['status'] is None and record(document.id)['documentType'] is None


def test_a_revoked_or_forged_token_is_401(document):
    issued = issue(AGENT)
    LibraryCredential.objects.filter(pk=issued.id).update(revoked_at='2026-12-01T00:00:00Z')
    for token in (issued.token, 'forged'):
        assert status_call(document.id, {'type': 'Test Plan', 'sessionId': 's1'}, token=token).status_code == 401
    assert record(document.id)['documentType'] is None


def test_a_credential_without_the_status_scope_is_403(document):
    issued = issue(AGENT)
    LibraryCredential.objects.filter(pk=issued.id).update(scopes=['register', 'merge'])
    assert status_call(document.id, {'type': 'Test Plan', 'sessionId': 's1'}, token=issued.token).status_code == 403
    assert record(document.id)['documentType'] is None


# ------------------------------------------------- REQ-11: CSRF follows the authentication

def _strict_session(username='person'):
    give_second_factor(get_user_model().objects.create_superuser(username, f'{username}@example.com', 'password123'))
    client = Client(enforce_csrf_checks=True)
    assert client.login(username=username, password='password123')
    return client


def test_a_token_call_is_not_csrf_checked(document):
    """``agent_client`` enforces CSRF and sends no cookie and no token; the
    other tests in this file pass through it."""
    issued = issue(AGENT)
    assert status_call(document.id, {'type': 'Test Plan', 'sessionId': 's1'}, token=issued.token,
                       client=agent_client()).status_code == 200


def test_a_session_call_without_the_csrf_token_is_403_even_with_a_bearer_header(document):
    client = _strict_session()
    for headers in ({}, {'Authorization': 'Bearer not-a-valid-token'}):
        response = client.post(f'/artifacts/{document.id}/metadata', data=json.dumps({'type': 'Test Plan'}),
                               content_type='application/json', headers=headers)
        assert response.status_code == 403, headers
    assert record(document.id)['documentType'] is None


def test_a_session_call_with_the_csrf_token_records_the_session_user_not_the_body(document):
    client = _strict_session('alice-real')
    client.get('/django-admin/')  # sets the CSRF cookie, as a page load does
    csrf = client.cookies['csrftoken'].value

    response = client.post(f'/artifacts/{document.id}/metadata',
                           data=json.dumps({'type': 'Feature Specification', 'governingPrd': new_prd(),
                                            'status': 'Draft', 'actor': 'bob',
                                            'sessionId': 'ignored'}),
                           content_type='application/json', headers={'X-CSRFToken': csrf})

    assert response.status_code == 200
    assert record(document.id)['statusHistory'][-1]['actor'] == 'alice-real'
