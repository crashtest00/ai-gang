"""
Definition Work Tracking (v8.1), REQ-13 — content hints computed on the
library API's status read and never stored.

Memory is stubbed at its two HTTP surfaces, the way Core reaches them:
memory-api's ``GET /lifecycle`` (``MEMORY_API_URL``) and the semantic query
interface's ``POST /sparql`` (``MEMORY_SEMANTICS_URL``), each a real server on
a real port, so "Memory is down" is a closed port and not a patched function.
Everything else is real: the document's bytes on the artifact volume, the
work items in Core's tables, the person's session and the library API.
"""

from __future__ import annotations

import json
import threading
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest
from django.contrib.auth import get_user_model
from django.contrib.auth.models import Group

from artifacts.models import Artifact
from tests.artifacts_support import MARKDOWN_BYTES, admin_client, stored_path, upload
from tests.test_library_access_support import record, status_call
from tests.test_library_app_support import csrf, lib, person  # noqa: F401 - lib is a fixture
from workitems import assignment, store
from workitems.models import WorkItem

PROJECT = 'test-project'
PRD = 'Major-version PRD'
FEATURE = 'Feature Specification'
SECTIONS = ['Product Contract', 'Problem', 'Goals']
LIFECYCLE = {'steps': [
    {'iri': 'urn:vertair:ontology:lifecycleStep1', 'order': 1, 'label': 'Start', 'storiesPer': 'Version',
     'produces': [], 'requiredSections': []},
    {'iri': 'urn:vertair:ontology:lifecycleStep2', 'order': 2, 'label': 'Draft the PRD', 'storiesPer': 'Version',
     'produces': [PRD], 'requiredSections': SECTIONS},
    {'iri': 'urn:vertair:ontology:lifecycleStep4', 'order': 4, 'label': 'Draft feature docs',
     'storiesPer': 'Document', 'produces': [FEATURE], 'requiredSections': ['Objective', 'Scope']},
]}


def prd_text(*, goals: str = 'Ship it.\n', problem: str = 'It is slow.\n', drop: str | None = None) -> bytes:
    parts = [('Product Contract', 'A contract.\n'), ('Problem', problem), ('Goals', goals)]
    return ('# A PRD\n\n' + ''.join(f'## {n}\n\n{b}\n' for n, b in parts if n != drop)).encode()


class Memory:
    """The two Memory surfaces Core reads, as one stub per surface."""

    def __init__(self, handler):
        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def _answer(self):
                length = int(self.headers.get('Content-Length') or 0)
                body = self.rfile.read(length).decode() if length else ''
                status, headers, payload = handler(self.command, self.path, body)
                self.send_response(status)
                for key, value in headers.items():
                    self.send_header(key, value)
                self.end_headers()
                self.wfile.write(payload if isinstance(payload, bytes) else json.dumps(payload).encode())

            do_GET = do_POST = _answer

        self.requests: list[tuple[str, str, str]] = []
        self.server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        self.url = f'http://127.0.0.1:{self.server.server_address[1]}'
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def close(self):
        self.server.shutdown()
        self.server.server_close()


class Stubs:
    def __init__(self, settings):
        self.settings = settings
        self.lifecycle = LIFECYCLE
        self.lifecycle_status = 200
        self.cites: list[str] = []            # the `?to` IRIs the cites query returns
        self.in_document: dict[str, str] = {}  # entity IRI -> document IRI
        self.incomplete = False
        self.calls: list[str] = []
        self.api = Memory(self._api)
        self.semantics = Memory(self._semantics)
        settings.MEMORY_API_URL = self.api.url
        settings.MEMORY_SEMANTICS_URL = self.semantics.url

    def _api(self, method, path, body):
        self.calls.append(f'{method} {path}')
        if self.lifecycle_status != 200:
            return self.lifecycle_status, {}, {'error': 'down'}
        return 200, {'Content-Type': 'application/json'}, self.lifecycle

    def _semantics(self, method, path, body):
        self.calls.append(f'{method} {path}')
        headers = {'Content-Type': 'application/sparql-results+json',
                   'Vertair-Incomplete': 'true' if self.incomplete else 'false'}
        if 'aig:cites' in body:
            rows = [{'to': {'type': 'uri', 'value': iri}} for iri in self.cites]
        else:
            rows = [{'node': {'type': 'uri', 'value': node}, 'document': {'type': 'uri', 'value': doc}}
                    for node, doc in self.in_document.items() if f'<{node}>' in body]
        return 200, headers, {'head': {}, 'results': {'bindings': rows}}

    def stop_api(self):
        self.api.close()

    def stop_semantics(self):
        self.semantics.close()

    def close(self):
        for stub in (self.api, self.semantics):
            try:
                stub.close()
            except Exception:  # noqa: BLE001 - already stopped by the test
                pass


@pytest.fixture
def memory(lib, settings):  # noqa: F811
    stubs = Stubs(settings)
    yield stubs
    stubs.close()


def doc_iri(artifact) -> str:
    return f'urn:vertair:artifact:{artifact.id}'


def new_prd(content: bytes | None = None) -> Artifact:
    admin = admin_client(f'u-{uuid.uuid4().hex[:8]}')
    artifact = upload(admin, content=content or prd_text(), filename='prd.md')
    assert status_call(artifact.id, {'type': PRD}, client=admin).status_code == 200
    return artifact


def set_status(client, artifact, status: str):
    response = client.post(f'/api/documents/{artifact.id}/status', data=json.dumps({'status': status}),
                           content_type='application/json', headers={'X-CSRFToken': csrf(client)})
    assert response.status_code == 200, response.content
    return response


def read_status(client, artifact) -> dict:
    response = client.get(f'/api/documents/{artifact.id}/status')
    assert response.status_code == 200, response.content
    return response.json()


def rewrite(env, artifact, content: bytes):
    stored_path(env, artifact).write_bytes(content)


def make_item(*, type_='task', status='ready', links=(), user=None, agent=None, name='X', parent=None):
    item_id = uuid.uuid4()
    fields = {'id': item_id, 'project': PROJECT, 'type': type_, 'displayName': name, 'status': status,
              'artifactLinks': [str(a.id) for a in links]}
    if user is not None:
        fields['assigneeUser'] = user
    if agent is not None:
        fields['assigneeAgentId'] = agent
    if parent is not None:
        fields['parentId'] = parent
    store.create_work_item(fields, actor='tester')
    return item_id


@pytest.fixture
def assignee(db):
    group, _ = Group.objects.get_or_create(name=assignment.ASSIGNABLE_USERS_GROUP)
    user = get_user_model().objects.create_user('dana')
    user.groups.add(group)
    return user.get_username()


# --------------------------------------------------- required sections

def test_an_empty_required_section_suggests_draft_and_changes_nothing(lib, memory):
    alice = person('alice')
    prd = new_prd(prd_text(goals='\n'))
    set_status(alice, prd, 'Ready for Audit')

    body = read_status(alice, prd)

    assert body['status'] == 'Ready for Audit'
    hint = body['contentHint']
    assert hint['available'] is True and hint['suggestedStatus'] == 'Draft'
    assert hint['message'] == 'Draft suggested: section Goals is empty'
    assert read_status(alice, prd)['status'] == 'Ready for Audit'
    assert len(record(prd.id)['statusHistory']) == 1


def test_a_missing_required_section_is_named_and_a_filled_one_removes_the_hint(lib, memory):
    alice = person('alice')
    prd = new_prd(prd_text(drop='Goals'))
    set_status(alice, prd, 'Ready for Audit')
    assert read_status(alice, prd)['contentHint']['message'] == 'Draft suggested: section Goals is missing'

    rewrite(lib, prd, prd_text())

    body = read_status(alice, prd)
    assert body['contentHint'] is None and body['status'] == 'Ready for Audit'
    assert len(body['statusHistory']) == 1


def test_a_section_holding_only_a_question_key_line_reads_as_empty(lib, memory):
    alice = person('alice')
    prd = new_prd(prd_text(goals='Question key: 6f1c0c1e-1111-4111-8111-111111111111\n'))
    set_status(alice, prd, 'WIP')
    assert read_status(alice, prd)['contentHint']['message'] == 'Draft suggested: section Goals is empty'


def test_a_numbered_heading_at_any_level_counts_and_a_fenced_heading_does_not(lib, memory):
    alice = person('alice')
    text = ('# A PRD\n\n### 1.1 Product Contract\n\nx\n\n#### 2 Problem\n\ny\n\n'
            '```\n## Goals\n\nnot a heading\n```\n').encode()
    prd = new_prd(text)
    set_status(alice, prd, 'Ready for Audit')
    assert read_status(alice, prd)['contentHint']['message'] == 'Draft suggested: section Goals is missing'


def test_a_section_runs_to_the_next_heading_of_the_same_or_higher_level_only(lib, memory):
    alice = person('alice')
    text = prd_text(goals='').replace(b'## Goals\n\n', b'## Goals\n\n### Sub\n\ndetail\n\n')
    prd = new_prd(text)
    set_status(alice, prd, 'Draft')
    # the sub-heading and its text belong to Goals, so Goals is filled
    assert read_status(alice, prd)['contentHint']['suggestedStatus'] == 'Ready for Audit'


# --------------------------------------------------- open decisions and tasks

def test_a_person_assigned_open_item_linked_to_the_document_suggests_wip(lib, memory, assignee):
    alice = person('alice')
    prd = new_prd()
    set_status(alice, prd, 'Ready for Audit')
    assert read_status(alice, prd)['contentHint'] is None

    decision = make_item(links=[prd], user=assignee, status='proposed', name='Decision')

    hint = read_status(alice, prd)['contentHint']
    assert hint['suggestedStatus'] == 'WIP'
    assert hint['reasons'] == [{'kind': 'open-work', 'workItemId': str(decision), 'type': 'task',
                                'status': 'proposed'}]
    assert str(decision) in hint['message']


def test_an_agent_assigned_task_does_not_and_a_closed_person_task_no_longer_does(lib, memory, assignee):
    alice = person('alice')
    prd = new_prd()
    set_status(alice, prd, 'Ready for Audit')
    make_item(links=[prd], agent='backend-agent')
    assert read_status(alice, prd)['contentHint'] is None

    for closing in ('cancelled', 'failed', 'done'):
        item = make_item(links=[prd], user=assignee)
        assert read_status(alice, prd)['contentHint']['suggestedStatus'] == 'WIP'
        store.transition_status(item, closing, actor='tester')
        assert read_status(alice, prd)['contentHint'] is None, closing


def test_a_wip_document_with_nothing_open_suggests_ready_for_audit(lib, memory):
    alice = person('alice')
    prd = new_prd()
    set_status(alice, prd, 'WIP')
    hint = read_status(alice, prd)['contentHint']
    assert hint['suggestedStatus'] == 'Ready for Audit'
    assert hint['message'].startswith('Ready for Audit suggested:')


# --------------------------------------------------- linked spikes

def spike_doc() -> Artifact:
    return upload(admin_client(f'u-{uuid.uuid4().hex[:8]}'), content=MARKDOWN_BYTES, filename='spike.md')


def test_a_cited_document_linked_by_an_open_spike_item_suggests_wip_until_it_is_done(lib, memory):
    alice = person('alice')
    prd = new_prd()
    set_status(alice, prd, 'Ready for Audit')
    spike = spike_doc()
    memory.cites = [doc_iri(spike)]
    item = make_item(type_='spike', links=[spike])

    hint = read_status(alice, prd)['contentHint']
    assert hint['suggestedStatus'] == 'WIP'
    assert hint['reasons'] == [{'kind': 'spike-not-reported', 'workItemId': str(item), 'status': 'ready'}]
    assert f'spike work item {item}' in hint['message']

    store.transition_status(item, 'in-progress', actor='tester')
    store.transition_status(item, 'done', actor='tester')
    assert read_status(alice, prd)['contentHint'] is None


def test_a_cited_document_linked_only_by_an_open_task_suggests_nothing(lib, memory):
    alice = person('alice')
    prd = new_prd()
    set_status(alice, prd, 'Ready for Audit')
    other = spike_doc()
    memory.cites = [doc_iri(other)]
    make_item(type_='task', links=[other], agent='backend-agent')
    assert read_status(alice, prd)['contentHint'] is None


def test_a_cited_section_is_resolved_to_its_document_and_a_citation_naming_no_document_is_ignored(lib, memory):
    alice = person('alice')
    prd = new_prd()
    set_status(alice, prd, 'Ready for Audit')
    spike = spike_doc()
    section = doc_iri(spike) + '#REQ-01'
    memory.cites = [section, 'urn:vertair:artifact:not-a-document#X', 'urn:vertair:elsewhere:thing']
    memory.in_document = {section: doc_iri(spike)}
    item = make_item(type_='spike', links=[spike])

    hint = read_status(alice, prd)['contentHint']
    assert [r['workItemId'] for r in hint['reasons']] == [str(item)]


# --------------------------------------------------- unavailable

def test_with_memory_stopped_the_read_returns_the_status_and_says_the_suggestion_is_unavailable(lib, memory):
    alice = person('alice')
    prd = new_prd(prd_text(goals='\n'))
    set_status(alice, prd, 'Ready for Audit')
    assert read_status(alice, prd)['contentHint']['suggestedStatus'] == 'Draft'

    memory.stop_api()

    body = read_status(alice, prd)
    assert body['status'] == 'Ready for Audit'
    assert body['contentHint']['available'] is False
    assert 'lifecycle view' in body['contentHint']['reason']
    assert 'suggestedStatus' not in body['contentHint']   # none computed from the earlier answer


def test_a_lifecycle_view_answering_an_error_is_unavailable(lib, memory):
    alice = person('alice')
    prd = new_prd()
    set_status(alice, prd, 'Draft')
    memory.lifecycle_status = 503
    assert read_status(alice, prd)['contentHint']['available'] is False


def test_the_semantic_query_interface_not_answering_is_unavailable_too(lib, memory):
    alice = person('alice')
    prd = new_prd()
    set_status(alice, prd, 'Ready for Audit')
    assert read_status(alice, prd)['contentHint'] is None

    memory.stop_semantics()

    hint = read_status(alice, prd)['contentHint']
    assert hint['available'] is False and 'semantic query interface' in hint['reason']


def test_an_incomplete_cites_answer_is_not_used(lib, memory):
    alice = person('alice')
    prd = new_prd()
    set_status(alice, prd, 'Ready for Audit')
    memory.incomplete = True
    hint = read_status(alice, prd)['contentHint']
    assert hint['available'] is False and 'incomplete' in hint['reason']


def test_a_document_whose_file_is_gone_has_an_unavailable_suggestion(lib, memory):
    alice = person('alice')
    prd = new_prd()
    set_status(alice, prd, 'Draft')
    stored_path(lib, prd).unlink()
    assert read_status(alice, prd)['contentHint']['available'] is False


# --------------------------------------------------- never stored, read only

def test_a_status_other_than_the_three_asks_memory_nothing_and_returns_no_hint(lib, memory):
    alice = person('alice')
    prd = new_prd()
    assert read_status(alice, prd)['contentHint'] is None                 # no status yet
    Artifact.objects.filter(pk=prd.pk).update(status='Audited')           # a status only Core's own v8.2 call sets
    assert read_status(alice, prd)['contentHint'] is None
    assert memory.calls == []


def test_the_set_does_not_compute_the_hint_and_the_record_holds_none(lib, memory):
    alice = person('alice')
    prd = new_prd(prd_text(goals='\n'))
    response = set_status(alice, prd, 'Ready for Audit')
    assert 'contentHint' not in response.json()
    assert memory.calls == []

    read_status(alice, prd)
    rec = record(prd.id)
    assert 'contentHint' not in rec and 'suggestion' not in rec
    assert rec['status'] == 'Ready for Audit' and len(rec['statusHistory']) == 1
    assert not WorkItem.objects.exists()


def test_each_read_asks_memory_again_and_keeps_nothing(lib, memory):
    alice = person('alice')
    prd = new_prd()
    set_status(alice, prd, 'Draft')
    read_status(alice, prd)
    read_status(alice, prd)
    assert memory.calls.count('GET /lifecycle') == 2
