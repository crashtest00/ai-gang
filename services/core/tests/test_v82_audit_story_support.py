"""
Shared helpers for the v8.2 Shovel Ready Audit Story and Delivered-task tests
(``test_v82_audit_story_*.py``, ``test_v82_delivery_check.py``). Holds no
tests of its own.

Every test runs against a real library repository made with ``manage.py
library_import`` (``tests/test_library_app_support.py``). PM Agents are
credentials issued by the operator's command and call Core's real routes
with their bearer token. A2A submissions reach the archive through
``a2a_archive.archive_entry``, the handler the archive consumer calls for
each stream entry.

The fixture catalog has no PM Agent entries, so ``audit_env`` works from a
temporary catalog and project list that add stand-in entries under the PM
Agents' ids: ``test-project`` names them, ``bare-project`` does not, and
``hello-world`` is copied from ScrumMaster's shipped project list, keeping
the agents the fixture catalog holds.
"""

from __future__ import annotations

import itertools
import json
import uuid
from pathlib import Path

import pytest
from django.test import Client

from artifacts.definition_steps import AUDIT_STEP_IRI, STEP_NAMESPACE
from tests.test_library_access_support import bearer, issue
from tests.test_library_app_support import REPO, _library_env, git, head, import_folder, record_for
from workitems import a2a_archive, registry, store
from workitems.envelope import Kind, build_envelope
from workitems.models import PassRecord, WorkItem, WorkItemLink

PROJECT = 'test-project'
BARE_PROJECT = 'bare-project'
DRAFTING = 'pm-drafting-agent'
ADJUDICATING = 'pm-adjudicating-agent'
STEP4 = STEP_NAMESPACE + 'lifecycleStep4'
MODEL = 'step-6-model'
RECORD_PATH = 'strategy/stage/AUDIT_RECORD.md'
PRD_PATH = 'strategy/stage/PRD.md'
FEATURE_PATH = 'strategy/stage/features/feature.md'

HELLO_WORLD = 'hello-world'
SHIPPED_PROJECTS = Path(__file__).resolve().parents[2] / 'scrummaster' / 'config' / 'projects.json'

_entry_ms = itertools.count(1_800_000_000_000)


def shipped_project(name):
    """A project's entry as ScrumMaster's shipped project list has it."""
    (entry,) = [p for p in json.loads(SHIPPED_PROJECTS.read_text())['projects'] if p['name'] == name]
    return entry


def _agent_entry(agent_id, suffix):
    return {'id': agent_id, 'displayName': agent_id, 'definitionPath': f'/agent-docs/agents/{agent_id}.md',
            'routing': {'channelSuffix': suffix}, 'agentCard': {'name': agent_id, 'description': 'stand-in'}}


def _known_agents_only(project, catalog):
    """The project's entry with only the agents the test catalog holds, so
    the registry loads it; which PM Agents it names is unchanged."""
    known = {agent['id'] for agent in catalog['agents']}
    return {**project, 'agents': [a for a in project['agents'] if a in known]}


def configure_pm_agents(settings, tmp_path):
    with open(settings.AGENTS_CATALOG_PATH) as fh:
        catalog = json.load(fh)
    catalog['agents'] += [_agent_entry(DRAFTING, 'pm-drafting'), _agent_entry(ADJUDICATING, 'pm-adjudicating')]
    catalog_path, projects_path = tmp_path / 'agents-pm.json', tmp_path / 'projects-pm.json'
    catalog_path.write_text(json.dumps(catalog))
    projects_path.write_text(json.dumps({'projects': [
        {'name': PROJECT, 'jiraProjectKey': 'TP',
         'agents': ['refinement-agent', 'backend-agent', DRAFTING, ADJUDICATING]},
        {'name': BARE_PROJECT, 'jiraProjectKey': 'BP', 'agents': ['refinement-agent', 'backend-agent']},
        _known_agents_only(shipped_project(HELLO_WORLD), catalog),
    ]}))
    original = settings.AGENTS_CATALOG_PATH, settings.PROJECTS_CONFIG_PATH
    settings.AGENTS_CATALOG_PATH, settings.PROJECTS_CONFIG_PATH = str(catalog_path), str(projects_path)
    registry.load(force=True)
    return original


@pytest.fixture
def audit_env(db, settings, tmp_path, redis_client, monkeypatch):
    original = configure_pm_agents(settings, tmp_path)
    env = _library_env(settings, tmp_path, redis_client, monkeypatch)
    import_folder(env, {'stage/PRD.md': b'# PRD\n\nThe stage PRD.\n',
                        'stage/features/feature.md': b'# Feature\n\nThe feature.\n'})
    env.drafting = issue(DRAFTING)
    env.adjudicating = issue(ADJUDICATING)
    env.prd = record_for(PRD_PATH)
    env.feature = record_for(FEATURE_PATH)
    yield env
    settings.AGENTS_CATALOG_PATH, settings.PROJECTS_CONFIG_PATH = original
    registry.load(force=True)


# ------------------------------------------------------------- work items

def make(type_, name, *, project=PROJECT, status='proposed', parent=None, agent=None, links=(), **extra):
    item_id = uuid.uuid4()
    fields = {'id': item_id, 'project': project, 'type': type_, 'displayName': name, 'status': status,
              'artifactLinks': [str(a.id) for a in links], **extra}
    if parent is not None:
        fields['parentId'] = parent
    if agent:
        fields['assigneeAgentId'] = agent
    store.create_work_item(fields, actor='tester')
    return item_id


def item(item_id) -> WorkItem:
    return WorkItem.objects.get(id=item_id)


def move(item_id, *statuses, actor='tester'):
    for status in statuses:
        store.transition_status(item_id, status, actor=actor)


def children(parent_id) -> list[WorkItem]:
    return list(WorkItem.objects.filter(parent_id=parent_id).order_by('created_at', 'id'))


def pass_tasks(story_id) -> list[WorkItem]:
    return [c for c in children(story_id) if c.display_name.startswith('audit-pass: ')]


def scope_task(story_id) -> WorkItem:
    (scope,) = [c for c in children(story_id) if c.display_name.startswith('audit-scope: ')]
    return scope


def blockers_of(item_id) -> set:
    return set(WorkItemLink.objects.filter(to_work_item_id=item_id, link_type='blocks')
               .values_list('from_work_item_id', flat=True))


def records(story_id) -> list[PassRecord]:
    return list(PassRecord.objects.filter(story_id=story_id).order_by('started_at', 'id'))


def open_pass_task_count(story_id) -> int:
    """INV-04's query: the story's `audit-pass` tasks still open, that is,
    not `done`, `cancelled` or `failed`. A pass task that ended `cancelled`
    or `failed` is not one a pass can still run on."""
    return sum(1 for t in pass_tasks(story_id) if t.status not in ('done', 'cancelled', 'failed'))


# --------------------------------------------------------------- library

def agent_write(env, token, session_id, path, content: bytes):
    """An agent writes a file in the working tree and merges it to ``main``
    with its own credential: the commit's actor is ``<agentId>:<session>``."""
    target = env.tree / path
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_bytes(content)
    response = Client(enforce_csrf_checks=True).post(
        '/api/merge', data=json.dumps({'sessionId': session_id}), content_type='application/json',
        headers=bearer(token))
    assert response.status_code == 200, response.content
    return response.json()['commit']


def host_commit(env, path, content: bytes, message='host edit'):
    """A commit made on ``main`` by other means than Core's merge: no
    ``Actor:`` trailer."""
    target = env.main / path
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_bytes(content)
    git(env.main, 'add', path)
    git(env.main, 'commit', '-q', '-m', message)
    return head(env)


# ------------------------------------------------------------ the archive

def archive_submission(task_id, session_id, *, project=PROJECT, state='completed'):
    """One gateway submission on the task, carrying the session id as the
    submit tool writes it, stored through the archive's real handler."""
    message = {'messageId': str(uuid.uuid4()), 'role': 'agent', 'kind': 'message',
               'parts': [{'kind': 'text', 'text': 'report'}], 'taskId': str(task_id),
               'metadata': {'sessionId': session_id}}
    envelope = build_envelope(Kind.GATEWAY_OPERATION, project, task_id=str(task_id),
                              payload={'message': message, 'state': state})
    target = {'stream': registry.gateway_stream_name(project), 'project': project,
              'kind': a2a_archive.GATEWAY_STREAM}
    result = a2a_archive.archive_entry(target, f'{next(_entry_ms)}-0', {'data': json.dumps(envelope)})
    assert result.get('stored'), result
    return result


# ------------------------------------------------------- the audit story

def audit_story(env, name='v9 stage 1', *, record=True, audited=None, project=PROJECT):
    """An audit story under a version, its audit record written and merged
    by the scope task's session and linked first, then the audited set."""
    version = make('version', 'v9', project=project)
    story = make(AUDIT_STEP_IRI, name, parent=version, project=project)
    if record:
        agent_write(env, env.drafting.token, 'scope-session', RECORD_PATH, b'# Audit record\n\n## Iteration log\n')
        store.add_artifact_link(story, record_for(RECORD_PATH).id, actor='tester')
    for document in (audited if audited is not None else [env.prd, env.feature]):
        store.add_artifact_link(story, document.id, actor='tester')
    return story


def first_pass_task(story, *, status='in-progress'):
    """The scope task done and the first `audit-pass` task created as REQ-01
    step 4 does, moved to ``status``."""
    scope = scope_task(story)
    move(scope.id, 'ready', 'in-progress', 'done')
    task = make('task', f'audit-pass: {item(story).display_name}', parent=story, agent=DRAFTING, status='ready')
    if status == 'in-progress':
        move(task, 'in-progress')
    return task


def start(env, task, session_id, *, token=None, kind='full', model=MODEL, **extra):
    body = {'sessionId': session_id, 'kind': kind, 'model': model, **extra}
    if session_id is None:
        body.pop('sessionId')
    return Client(enforce_csrf_checks=True).post(
        f'/work-items/{task}/start-pass', data=json.dumps(body), content_type='application/json',
        headers=bearer(token or env.drafting.token))


def write_iteration_row(env, session_id, run_by, commit):
    """The pass's iteration-log row, merged to ``main`` before its verdict."""
    current = (env.main / RECORD_PATH).read_bytes()
    row = f'| pass | Run by {run_by} | commit {commit} |\n'.encode()
    return agent_write(env, env.drafting.token, session_id, RECORD_PATH, current + row)


def verdict(env, task, session_id, value, *, token=None):
    return Client(enforce_csrf_checks=True).post(
        f'/work-items/{task}/record-pass', data=json.dumps({'sessionId': session_id, 'verdict': value}),
        content_type='application/json', headers=bearer(token or env.drafting.token))


def started(env, task, session_id, **kwargs) -> dict:
    response = start(env, task, session_id, **kwargs)
    assert response.status_code == 201, response.content
    return response.json()


def run_pass(env, task, session_id, value, **kwargs):
    """Start, write the iteration row, and record ``value``."""
    body = started(env, task, session_id, **kwargs)
    write_iteration_row(env, session_id, body['runBy'], body['commit'])
    return body, verdict(env, task, session_id, value)


__all__ = ['REPO', 'host_commit']
