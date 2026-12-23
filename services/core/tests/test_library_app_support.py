"""
Shared helpers for the v8.0 Agent Document Access tests, piece B
(``test_library_app_*.py``): Core's ``library`` app. Holds no tests of its
own.

Every test runs against a real git repository in a temporary directory: the
artifact root's ``git/`` is the ``library-main`` volume and a sibling
directory is ``LIBRARY_WORK_ROOT``. A repository is made the way an operator
makes one, with ``manage.py library_import``. A person is a real Django user
logged in through Core's session, calling with CSRF enforced; an agent is a
credential issued by the operator's command, presenting its bearer token.
"""

from __future__ import annotations

import io
import json
import subprocess
from pathlib import Path

import pytest
from django.contrib.auth import get_user_model
from django.contrib.auth.models import Permission
from django.core.management import call_command
from django.test import Client

from artifacts.events import ARTIFACT_EVENT_STREAM
from tests.artifacts_support import _build_env, give_second_factor
from tests.test_library_access_support import AGENT, bearer, issue, seed_document_types

REPO = 'library'
__all__ = ['AGENT', 'bearer', 'issue']


def _library_env(settings, tmp_path, redis_client, monkeypatch):
    env = _build_env(settings, tmp_path, redis_client)
    seed_document_types()
    (env.root / 'git').mkdir()
    work = tmp_path / 'library-work'
    work.mkdir()
    monkeypatch.setenv('LIBRARY_WORK_ROOT', str(work))
    env.work = work
    env.main = env.root / 'git' / REPO
    env.tree = work / REPO
    env.tmp = tmp_path
    return env


@pytest.fixture
def lib(db, settings, tmp_path, redis_client, monkeypatch):
    return _library_env(settings, tmp_path, redis_client, monkeypatch)


@pytest.fixture
def committed_lib(transactional_db, settings, tmp_path, redis_client, monkeypatch):
    return _library_env(settings, tmp_path, redis_client, monkeypatch)


# ------------------------------------------------------------------ people

def person(username: str = 'alice', *, permitted: bool = True, active: bool = True) -> Client:
    """A logged-in Core user, calling as a browser does: CSRF enforced."""
    user = get_user_model().objects.create_user(username, f'{username}@example.com', 'pw-123456', is_active=active)
    if permitted:
        user.user_permissions.add(Permission.objects.get(codename='change_artifact',
                                                         content_type__app_label='artifacts'))
    give_second_factor(user)
    client = Client(enforce_csrf_checks=True)
    client.force_login(user)
    return client


def csrf(client: Client) -> str:
    """The CSRF token ``GET /api/me`` returns for this session."""
    response = client.get('/api/me')
    assert response.status_code == 200, response.content
    return response.json()['csrfToken']


def agent_client() -> Client:
    return Client(enforce_csrf_checks=True)


# --------------------------------------------------------------- documents

def doc_url(ref: str) -> str:
    return f'/api/documents/{ref}'


def git_ref(path: str) -> str:
    return f'git/{REPO}/{path}'


def read(client: Client, ref: str):
    return client.get(doc_url(ref))


def save(client: Client, ref: str, content: bytes, etag: str | None, *, token: str | None = None, **headers):
    if etag is not None:
        headers['If-Match'] = etag
    if token is not None:
        headers['X-CSRFToken'] = token
    return client.put(doc_url(ref), data=content, content_type='application/octet-stream', headers=headers)


def merge(client: Client, body: dict | None = None, *, token: str | None = None, headers: dict | None = None):
    headers = dict(headers or {})
    if token is not None:
        headers['X-CSRFToken'] = token
    return client.post('/api/merge', data=json.dumps(body or {}), content_type='application/json', headers=headers)


# --------------------------------------------------------------------- git

def git(directory, *args: str) -> str:
    result = subprocess.run(['git', '-c', 'user.name=Host', '-c', 'user.email=host@example.com', *args],
                            cwd=directory, capture_output=True, text=True)
    assert result.returncode == 0, result.stderr
    return result.stdout.strip()


def head(env, branch: str = 'main') -> str:
    return git(env.main, 'rev-parse', branch)


def import_folder(env, files: dict[str, bytes], *, folder: str = 'strategy', name: str = 'source') -> str:
    """``library_import --folder <folder>/ --from <dir>`` over these files;
    returns its output."""
    source = Path(env.tmp) / name
    for relative, content in files.items():
        path = source / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(content)
    out = io.StringIO()
    call_command('library_import', '--folder', f'{folder}/', '--from', str(source), stdout=out)
    return out.getvalue()


def reconcile() -> str:
    out = io.StringIO()
    call_command('library_reconcile', '--once', stdout=out)
    return out.getvalue()


# ------------------------------------------------------------------ events

def outbox_events(artifact_id=None) -> list[dict]:
    """The ``artifact.uploaded`` payloads written to the outbox, oldest
    first (the relay publishes them verbatim)."""
    from workitems.models import OutboxEvent

    rows = OutboxEvent.objects.filter(stream=ARTIFACT_EVENT_STREAM).order_by('created_at', 'id')
    payloads = [r.envelope['payload'] for r in rows if r.envelope['payload'].get('eventType') == 'artifact.uploaded']
    return [p for p in payloads if artifact_id is None or p['artifactId'] == str(artifact_id)]


def record_for(path: str):
    from artifacts.models import Artifact

    return Artifact.objects.filter(file=f'git/{REPO}/{path}').first()

