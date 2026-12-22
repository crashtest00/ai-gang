"""Lifecycle Profile REQ-07 and REQ-08 (and INV-01, INV-03, INV-04), through
``GET /lifecycle`` as memory-api serves it.

Memory's suite has no Core: it runs these Acceptances with Core stubbed, and
the deployment clauses (compose files, images, Core's migrations, a stopped
Memory) run in the build's acceptance proof."""

import logging
import pathlib
import re
import socket

import pytest
from django.test import Client

from tests.lifecycle_support import read_view

# No ``django_db`` mark anywhere in this file: pytest-django refuses any
# database access, so a passing test proves the view needs none.


def test_two_reads_are_byte_identical_and_each_step_carries_its_iri():
    client = Client()
    first, second = client.get('/lifecycle'), client.get('/lifecycle')
    assert first.status_code == 200 and first['Content-Type'] == 'application/json'
    assert first.content == second.content
    assert all(step['iri'].startswith('urn:vertair:ontology:') for step in read_view(client)['steps'])


@pytest.mark.parametrize('method', ['post', 'put', 'delete', 'patch'])
def test_every_write_method_is_refused_with_405(method):
    response = getattr(Client(), method)('/lifecycle', data='{}', content_type='application/json')
    assert response.status_code == 405
    assert response['Allow'] == 'GET'


def test_every_read_is_in_the_container_log(caplog):
    caplog.set_level(logging.INFO, logger='memory.reads')
    Client().get('/lifecycle')
    logged = [r.getMessage() for r in caplog.records if r.name == 'memory.reads']
    assert logged == ['read GET /lifecycle -> 200']


def test_the_view_adds_no_caller_check():
    # No credential, header or session: the read answers as every memory-api read does.
    assert Client().get('/lifecycle').status_code == 200


def test_the_view_answers_with_no_network_and_no_database(monkeypatch):
    """Core unreachable, derivation stopped: the view is computed from the loaded
    profile, so it touches neither Core (a socket) nor the derived store or
    Memory's database (pytest-django refuses it here)."""
    def refuse(*args, **kwargs):
        raise OSError('the network is down')
    monkeypatch.setattr(socket.socket, 'connect', refuse)
    monkeypatch.setattr(socket, 'create_connection', refuse)
    assert Client().get('/lifecycle').status_code == 200


def test_the_view_carries_no_document_type_status_history_or_commit():
    def keys(node):
        if isinstance(node, dict):
            return set(node) | {k for v in node.values() for k in keys(v)}
        if isinstance(node, list):
            return {k for v in node for k in keys(v)}
        return set()
    found = keys(read_view(Client()))
    assert found == {'steps', 'iri', 'order', 'label', 'storiesPer', 'produces', 'requiredSections', 'work',
                     'checks', 'model', 'comment', 'invocation'}


def test_the_view_is_unchanged_by_anything_core_holds():
    """A status or type set through Core's call is Core's alone: the view's
    bytes depend only on the loaded profile, and no Memory code path from the
    view reads Core."""
    import lifecycle.steps
    import lifecycle.views
    for module in (lifecycle.steps, lifecycle.views):
        source = pathlib.Path(module.__file__).read_text()
        assert not re.search(r'^\s*(from|import)\s+(extraction\.core_client|requests|urllib|httpx)', source, re.M)
    assert Client().get('/lifecycle').content == Client().get('/lifecycle').content


def test_memory_holds_no_status_or_commit_table():
    """REQ-08: Memory holds no document's status, status history or recorded
    commit (Ontology Profile REQ-06's statement; Document Declarations REQ-01)."""
    from django.apps import apps
    fields = {f.name for model in apps.get_models() for f in model._meta.get_fields()}
    assert not {name for name in fields if 'status_history' in name or 'recorded_commit' in name
                or name == 'document_status' or name == 'latest_commit'}
