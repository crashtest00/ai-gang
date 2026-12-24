"""
Shared helpers for the v8.0 Agent Document Access tests, piece A
(``test_library_access_*.py``). Holds no tests of its own.

Credentials are issued through the operator's real command
(``issue_library_credential``) and presented as an agent presents them, a
bearer header on Core's real endpoints.
"""

from __future__ import annotations

import importlib
import io
import json
import os
import uuid
from types import SimpleNamespace

import pytest
from django.apps import apps
from django.core.management import call_command
from django.test import Client

from artifacts.models import Artifact
from tests.artifacts_support import _build_env
from tests.module_support import core_module_copy

AGENT = 'refinement-agent'
OTHER_AGENT = 'backend-agent'
REGISTER_URL = '/artifacts/register'


def seed_document_types():
    """The seeded rows. A transactional test elsewhere truncates every
    table, seed rows included, so the seed migrations' own functions are run
    against the live registry (idempotent)."""
    for name in ('0003_seed_document_types', '0006_seed_more_document_types'):
        importlib.import_module(f'artifacts.migrations.{name}').seed(apps, None)


@pytest.fixture
def library_env(db, settings, tmp_path, redis_client):
    env = _build_env(settings, tmp_path, redis_client)
    seed_document_types()
    return env


@pytest.fixture
def committed_library_env(transactional_db, settings, tmp_path, redis_client):
    env = _build_env(settings, tmp_path, redis_client)
    seed_document_types()
    return env


def issue(name: str = AGENT, credential_class: str = 'agent') -> SimpleNamespace:
    """Issue through the real command; returns the token it printed and the
    id it reported."""
    out, err = io.StringIO(), io.StringIO()
    call_command('issue_library_credential', '--class', credential_class, '--name', name, stdout=out, stderr=err)
    token = out.getvalue().strip()
    credential_id = err.getvalue().split('issued credential ', 1)[1].split(':', 1)[0]
    return SimpleNamespace(token=token, id=credential_id, name=name)


def bearer(token: str) -> dict:
    return {'Authorization': f'Bearer {token}'}


def agent_client() -> Client:
    """An agent carries no cookie and no CSRF token; CSRF is enforced, as it
    is for a real caller, so a pass here is a pass in production."""
    return Client(enforce_csrf_checks=True)


def write_incoming(env, agent_id: str, name: str, content: bytes = b'# Agent note\n') -> str:
    """Write a file where an agent writes it; returns its ``incomingPath``."""
    directory = env.root / '_incoming' / agent_id
    directory.mkdir(parents=True, exist_ok=True)
    (directory / name).write_bytes(content)
    return f'_incoming/{agent_id}/{name}'


def register(token: str, incoming_path: str, *, session_id: str = 's1', original_filename: str = 'x.md',
             client: Client | None = None, **extra):
    body = {'incomingPath': incoming_path, 'originalFilename': original_filename, 'sessionId': session_id, **extra}
    return (client or agent_client()).post(REGISTER_URL, data=json.dumps(body), content_type='application/json',
                                           headers=bearer(token))


def status_call(artifact_id, body: dict, *, token: str | None = None, client: Client | None = None):
    headers = bearer(token) if token else {}
    return (client or agent_client()).post(f'/artifacts/{artifact_id}/metadata', data=json.dumps(body),
                                           content_type='application/json', headers=headers)


def record(artifact_id) -> dict:
    return json.loads(Client().get(f'/artifacts/{artifact_id}', {'record': 'true'}).content)


def new_prd() -> str:
    """The id of a new document of type ``Major-version PRD``: what a call that
    types a Feature Specification names (Governing PRD Link REQ-06). Written
    straight to the database, so that it announces nothing."""
    path = f'prds/{uuid.uuid4().hex}/PRD.md'
    return str(Artifact.objects.create(file=path, original_filename='PRD.md', document_type_id='Major-version PRD').pk)


def typed_as(type_name: str) -> dict:
    """The body of the status call that gives a document this type."""
    return {'type': type_name, **({'governingPrd': new_prd()} if type_name == 'Feature Specification' else {})}


def read_bytes(artifact_id) -> bytes:
    return b''.join(Client().get(f'/artifacts/{artifact_id}').streaming_content)


def modules_without(tmp_path, agent_id: str) -> str:
    """A modules directory holding a copy of the core module with one agent
    removed from its manifest, as removing it from the module does."""
    root = os.path.join(tmp_path, 'modules-without')
    manifest_path = core_module_copy(root) / 'package.json'
    manifest = json.loads(manifest_path.read_text(encoding='utf-8'))
    del manifest['vertair']['agents'][agent_id]
    manifest['standardagent']['entryAgents'].remove(agent_id)
    manifest_path.write_text(json.dumps(manifest), encoding='utf-8')
    return root
