"""Shared fixtures for the tests of an agent's mid-task query (Agent Memory
Query; test_retrieval_credentials.py, test_retrieval_caller.py,
test_retrieval_bound.py, test_retrieval_query_lists.py).

``modules`` stands in for the installed agent modules that compose mounts
read-only: a directory of packages whose manifests offer ``AGENT`` and
``OTHER_AGENT``. ``ask_as`` sends a request through the real ``/retrieve``
with an agent's caller and credential."""

import json
import uuid

import pytest

AGENT, OTHER_AGENT = 'refinement-agent', 'quality-agent'
ITEM = '0b6f6f0e-3c1d-4c39-9d0a-5a8f1f6d2b11'


def offer(directory, module, agents):
    """Write a module whose manifest offers ``agents``."""
    (directory / module).mkdir(exist_ok=True)
    (directory / module / 'package.json').write_text(json.dumps(
        {'name': module, 'vertair': {'agents': {agent: {} for agent in agents}}}))


@pytest.fixture
def modules(tmp_path, settings):
    directory = tmp_path / 'modules'
    directory.mkdir()
    offer(directory, 'core', [AGENT])
    offer(directory, 'quality-engineer', [OTHER_AGENT])
    settings.VERTAIR_MODULES_PATH = str(directory)
    return directory


@pytest.fixture
def token(db, modules):
    from retrieval.credentials import issue
    return issue(AGENT)[1]


def caller(**fields):
    return {'kind': 'agent', 'sessionId': 'session-1', 'workItemId': ITEM, **fields}


def post(client, body, token=None):
    """The raw response to a request."""
    headers = {'Authorization': f'Bearer {token}'} if token is not None else {}
    return client.post('/retrieve', data=json.dumps(body), content_type='application/json', headers=headers)


def ask_as(client, token, question, **fields):
    """An agent's mid-task query: ``(status, body)``."""
    response = post(client, {'question': question, 'caller': caller(), **fields}, token)
    return response.status_code, response.json()


def unknown_id():
    return str(uuid.uuid4())
