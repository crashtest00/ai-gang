"""
Shovel Ready Audit Story (v8.2), passes: REQ-02 (the record's place and its refusal), REQ-06 (start-pass),
REQ-08 (independence), REQ-09 (the authors read), REQ-10 (``Run by`` and the
session cross-check), REQ-13 (record-pass), REQ-14 (the next pass on
``Fail`` and on an open record that ends), REQ-15 (``Pass`` completes the
story), REQ-18's Core side (the record announced for indexing), INV-01
and INV-03.

Every call is made as a PM Agent makes it: its own library credential's
bearer token on Core's real routes, against a real library repository on
``main``. Sessions' A2A submissions reach the archive through the archive
consumer's handler.
"""

from __future__ import annotations

import json

import pytest
from django.db import IntegrityError, transaction
from django.test import Client

from artifacts.models import CALLER_CORE, CALLER_PERSON, MetadataRefused, apply_metadata
from tests.test_library_app_support import csrf, git, head, merge, outbox_events, person, record_for
from tests.test_v82_audit_story_support import (  # noqa: F401 - audit_env is a fixture
    DRAFTING, FEATURE_PATH, MODEL, PRD_PATH, RECORD_PATH, agent_write, archive_submission, audit_env,
    audit_story, blockers_of, first_pass_task, host_commit, item, make, move, open_pass_task_count,
    pass_tasks, records, run_pass, start, started, verdict, write_iteration_row,
)
from workitems import audit_story as audit_story_rules
from workitems.models import PassRecord, WorkItem, WorkItemComment


def error(response) -> str:
    return response.json()['error']


# --------------------------------------------------------------------- REQ-02

def test_req02_start_is_refused_without_the_record_at_position_0_or_any_audited_document(audit_env):
    no_links = audit_story(audit_env, 'no links', record=False, audited=[])
    task = first_pass_task(no_links)
    response = start(audit_env, task, 's-1')
    assert response.status_code == 409 and error(response) == 'audit-record-missing'

    only_record = audit_story(audit_env, 'only the record', audited=[])
    task = first_pass_task(only_record)
    response = start(audit_env, task, 's-1')
    assert response.status_code == 409 and error(response) == 'audited-set-empty'
    assert not PassRecord.objects.exists()


def test_req02_the_record_is_untyped_at_position_0_and_the_set_follows(audit_env):
    story = audit_story(audit_env)
    links = Client().get(f'/work-items/{story}', {'full': 'true'}).json()['artifact_links']
    assert [link['artifact_id'] for link in links] == [
        str(record_for(RECORD_PATH).id), str(audit_env.prd.id), str(audit_env.feature.id)]
    audit_record = record_for(RECORD_PATH)
    assert audit_record.document_type is None and audit_record.source == 'git'
    assert audit_record.uploaded_by == f'{DRAFTING}:scope-session'
    # Untyped, so it carries no status: Core's metadata call refuses one.
    with pytest.raises(MetadataRefused) as refused:
        apply_metadata(audit_record.pk, actor='platform:core', caller=CALLER_CORE, status='In Progress')
    assert refused.value.code == 'no-statuses-for-type'
    audit_record.refresh_from_db()
    assert audit_record.status is None


# --------------------------------------------------------------------- REQ-18

def test_req18_the_audit_record_is_announced_for_indexing_whatever_its_type(audit_env):
    """Core's side of REQ-18: every merge of the audit record writes the same
    ``artifact.uploaded`` event the indexer consumes for any stored library
    file, typed or not; the event carries no document type to depend on."""
    audit_story(audit_env)
    audit_record = record_for(RECORD_PATH)
    current = (audit_env.main / RECORD_PATH).read_bytes()
    agent_write(audit_env, audit_env.drafting.token, 'pass-1', RECORD_PATH,
                current + b'\n### SR-1-01 - the quartz lantern contradiction\n')
    events = outbox_events(audit_record.id)
    assert [e['action'] for e in events] == ['created', 'replaced']
    assert all(e['path'] == f'git/library/{RECORD_PATH}' for e in events)
    assert all('documentType' not in e and 'status' not in e for e in events)

    apply_metadata(audit_record.pk, actor='tester', caller=CALLER_PERSON, document_type='Doc-vs-Code Audit')
    current = (audit_env.main / RECORD_PATH).read_bytes()
    agent_write(audit_env, audit_env.drafting.token, 'pass-2', RECORD_PATH, current + b'\n### SR-2-01 - another\n')
    events = outbox_events(audit_record.id)
    assert [e['action'] for e in events] == ['created', 'replaced', 'replaced']
    assert record_for(RECORD_PATH).document_type_id == 'Doc-vs-Code Audit'


# --------------------------------------------------------------------- REQ-06

def test_req06_a_pass_reads_main_s_head_and_snapshots_the_set(audit_env):
    story = audit_story(audit_env)
    task = first_pass_task(story)
    # A working-tree edit that is not merged is not part of the revision.
    (audit_env.tree / PRD_PATH).write_bytes(b'# PRD\n\nA contradiction, not merged.\n')

    body = started(audit_env, task, 'pass-1')

    assert body['commit'] == head(audit_env)
    assert body['outcome'] == 'open' and body['kind'] == 'full' and body['model'] == MODEL
    assert body['runBy'] == f'{DRAFTING}:pass-1'
    assert [(d['artifactId'], d['path']) for d in body['documents']] == [
        (str(audit_env.prd.id), f'git/library/{PRD_PATH}'), (str(audit_env.feature.id), f'git/library/{FEATURE_PATH}')]
    for document in body['documents']:
        _, relative = document['path'].split('/', 2)[1:]
        assert document['commit'] == _last(audit_env, relative)
    assert b'not merged' not in _show(audit_env, body['commit'], PRD_PATH)


def _last(env, relative):
    return git(env.main, 'log', '-1', '--format=%H', 'main', '--', relative)


def _show(env, commit, relative):
    return git(env.main, 'show', f'{commit}:{relative}').encode()


def test_req06_a_second_pass_task_is_refused_while_one_is_open_and_a_retry_supersedes(audit_env):
    story = audit_story(audit_env)
    task = first_pass_task(story)
    first = started(audit_env, task, 'attempt-1')

    other = make('task', 'audit-pass: v9 stage 1 (by hand)', parent=story, agent=DRAFTING, status='ready')
    move(other, 'in-progress')
    response = start(audit_env, other, 'other-session')
    assert response.status_code == 409 and error(response) == 'pass-already-open'

    retry = started(audit_env, task, 'attempt-2')
    assert PassRecord.objects.get(id=first['id']).outcome == 'Abandoned'
    assert retry['outcome'] == 'open'
    assert len(pass_tasks(story)) == 2  # no next pass task for a supersession


def test_req06_kind_rules_the_first_pass_is_full_and_verification_names_the_failed_pass(audit_env):
    story = audit_story(audit_env)
    task = first_pass_task(story)
    response = start(audit_env, task, 'p1', kind='verification')
    assert response.status_code == 409 and error(response) == 'first-pass-must-be-full'
    started(audit_env, task, 'p1a')
    response = start(audit_env, task, 'p1b', kind='verification')
    assert response.status_code == 409 and error(response) == 'first-pass-must-be-full'
    assert [r.outcome for r in records(story)] == ['open']  # the refused retry changed nothing

    body = started(audit_env, task, 'p1c')
    write_iteration_row(audit_env, 'p1c', body['runBy'], body['commit'])
    assert verdict(audit_env, task, 'p1c', 'Fail').status_code == 200
    following = pass_tasks(story)[-1]
    move(following.id, 'in-progress')

    response = start(audit_env, following.id, 'p2', kind='verification', previousCommit='f' * 40)
    assert response.status_code == 409 and error(response) == 'previous-commit-mismatch'
    accepted = started(audit_env, following.id, 'p2', kind='verification', previousCommit=body['commit'])
    assert accepted['previousCommit'] == body['commit']


def test_req06_only_the_assigned_agent_on_an_in_progress_pass_task_of_an_open_story(audit_env):
    story = audit_story(audit_env)
    task = first_pass_task(story, status='ready')
    response = start(audit_env, task, 's')
    assert response.status_code == 409 and error(response) == 'task-not-in-progress'
    move(task, 'in-progress')
    response = start(audit_env, task, 's', token=audit_env.adjudicating.token)
    assert response.status_code == 403 and error(response) == 'not-assigned-to-caller'
    plain = make('task', 'Adjudicate: x', parent=story, agent=DRAFTING, status='in-progress')
    response = start(audit_env, plain, 's')
    assert response.status_code == 409 and error(response) == 'not-an-audit-pass-task'
    response = Client().post(f'/work-items/{task}/start-pass', data='{}', content_type='application/json')
    assert response.status_code == 401
    assert not PassRecord.objects.exists()


def test_req06_a_document_missing_from_main_refuses_the_start_naming_it(audit_env):
    story = audit_story(audit_env)
    task = first_pass_task(story)
    git(audit_env.main, 'rm', '-q', FEATURE_PATH)
    git(audit_env.main, 'commit', '-q', '-m', 'remove')
    response = start(audit_env, task, 's')
    assert response.status_code == 409 and error(response) == 'document-not-on-main'
    assert response.json()['artifact'] == str(audit_env.feature.id)
    assert not PassRecord.objects.exists()


# --------------------------------------------------------------------- REQ-08

def _remediation_with_session(env, story, document, session_id):
    task = make('task', 'audit-remediation: fix', parent=story, agent=DRAFTING, links=[document])
    archive_submission(task, session_id)
    move(task, 'ready', 'in-progress', 'done')
    return task


def test_req06_a_task_with_a_verdict_is_refused_a_second_start_while_an_open_record_still_retries(audit_env):
    story = audit_story(audit_env)
    task = first_pass_task(story)
    _, response = run_pass(audit_env, task, 'p', 'Fail')
    assert response.status_code == 200
    assert item(task).status == 'in-progress'  # the failed task stays until its session completes it

    response = start(audit_env, task, 'p-again')
    assert response.status_code == 409 and error(response) == 'pass-already-recorded'
    assert [r.outcome for r in records(story)] == ['Fail']

    # An open record of the same task is still a retry.
    retry_task = pass_tasks(story)[-1].id
    move(retry_task, 'in-progress')
    started(audit_env, retry_task, 'attempt-1')
    assert started(audit_env, retry_task, 'attempt-2')['outcome'] == 'open'


def test_req06_a_task_with_a_refused_record_is_refused_a_second_start(audit_env):
    story = audit_story(audit_env)
    _remediation_with_session(audit_env, story, audit_env.prd, 'remediator')
    task = first_pass_task(story)
    assert error(start(audit_env, task, 'remediator')) == 'session-authored-document'
    move(task, 'in-progress')  # a cancelled task put back in progress by hand
    response = start(audit_env, task, 'independent')
    assert response.status_code == 409 and error(response) == 'pass-already-recorded'


def test_req08_a_session_that_remediated_an_audited_document_is_refused(audit_env):
    story = audit_story(audit_env)
    remediation = _remediation_with_session(audit_env, story, audit_env.feature, 'remediator')
    task = first_pass_task(story)

    response = start(audit_env, task, 'remediator')

    assert response.status_code == 409 and error(response) == 'session-authored-document'
    (row,) = response.json()['evidence']
    assert row['source'] == 'Tasks' and row['taskId'] == str(remediation)
    assert row['artifactId'] == str(audit_env.feature.id)
    (record,) = records(story)
    assert record.outcome == 'Refused' and record.run_by == f'{DRAFTING}:remediator'
    assert record.commit is None and record.evidence == response.json()['evidence']
    assert item(task).status == 'cancelled'
    (comment,) = WorkItemComment.objects.filter(work_item_id=task)
    assert comment.author == 'platform:core' and FEATURE_PATH in comment.body and str(remediation) in comment.body
    following = pass_tasks(story)[-1]
    assert following.id != task and str(following.id) == response.json()['nextTaskId']
    assert open_pass_task_count(story) == 1  # INV-04

    move(following.id, 'in-progress')
    assert started(audit_env, following.id, 'independent')['outcome'] == 'open'


def test_req08_a_session_that_committed_to_an_audited_document_is_refused(audit_env):
    story = audit_story(audit_env)
    agent_write(audit_env, audit_env.drafting.token, 'drafter', PRD_PATH, b'# PRD\n\nRevised.\n')
    task = first_pass_task(story)
    response = start(audit_env, task, 'drafter')
    assert response.status_code == 409
    assert [r['source'] for r in response.json()['evidence']] == ['Commits']


# --------------------------------------------------------------------- REQ-09

def test_req09_the_authors_read_returns_every_source(audit_env):
    path = 'strategy/stage/features/second.md'
    created = agent_write(audit_env, audit_env.drafting.token, 'creator', path, b'# Second\n')
    document = record_for(path)
    remediation = make('task', 'audit-remediation: second.md', agent=DRAFTING, links=[document])
    archive_submission(remediation, 'remediator')
    remediated = agent_write(audit_env, audit_env.drafting.token, 'remediator', path, b'# Second\n\nfix\n')
    alice = person('alice')
    (audit_env.tree / path).write_bytes(b'# Second\n\nfix\n\nby alice\n')
    assert merge(alice, token=csrf(alice)).status_code == 200
    by_person = head(audit_env)
    unattributed = host_commit(audit_env, path, b'# Second\n\nhost\n')
    # An audit kind's task linked to the document is not evidence.
    mechanical = make('task', 'audit-mechanical: second.md', agent=DRAFTING, links=[document])
    archive_submission(mechanical, 'checker')

    response = Client().get(f'/document-authors/{document.id}')
    assert response.status_code == 200
    rows = response.json()['authors']

    assert {r['source'] for r in rows} == {'Creation', 'Commits', 'Tasks', 'person', 'unattributed'}
    assert [r for r in rows if r['source'] == 'Creation'][0]['actor'] == f'{DRAFTING}:creator'
    commits = {r['commit']: r for r in rows if r['commit']}
    assert commits[created]['source'] == 'Commits' and commits[created]['sessionId'] == 'creator'
    assert commits[remediated]['actor'] == f'{DRAFTING}:remediator'
    assert commits[by_person]['source'] == 'person' and commits[by_person]['actor'] == 'alice'
    assert commits[by_person]['sessionId'] is None
    assert commits[unattributed]['source'] == 'unattributed' and commits[unattributed]['actor'] is None
    (task_row,) = [r for r in rows if r['source'] == 'Tasks']
    assert task_row['taskId'] == str(remediation) and task_row['sessionId'] == 'remediator'
    assert 'checker' not in {r['sessionId'] for r in rows}

    # Up to an earlier commit, later commits are not rows.
    earlier = Client().get(f'/document-authors/{document.id}', {'upTo': remediated}).json()['authors']
    assert {r['commit'] for r in earlier if r['commit']} == {created, remediated}


def test_req09_a_pass_record_lists_the_person_and_unattributed_commits(audit_env):
    story = audit_story(audit_env)
    alice = person('alice')
    (audit_env.tree / PRD_PATH).write_bytes(b'# PRD\n\nby alice\n')
    assert merge(alice, token=csrf(alice)).status_code == 200
    by_person = head(audit_env)
    unattributed = host_commit(audit_env, FEATURE_PATH, b'# Feature\n\nhost\n')
    task = first_pass_task(story)

    body = started(audit_env, task, 'reader')

    listed = {(c['source'], c['commit'], c['path']) for c in body['unaccountedCommits']}
    assert ('person', by_person, f'git/library/{PRD_PATH}') in listed
    assert ('unattributed', unattributed, f'git/library/{FEATURE_PATH}') in listed
    assert all(c['source'] in ('person', 'unattributed') for c in body['unaccountedCommits'])


# --------------------------------------------------------------------- REQ-10

def test_req10_run_by_takes_the_agent_from_the_credential_and_needs_a_session(audit_env):
    story = audit_story(audit_env)
    task = first_pass_task(story)
    response = start(audit_env, task, None)
    assert response.status_code == 400 and error(response) == 'session-id-required'
    body = started(audit_env, task, 'mine', agentId='someone-else', actor='someone-else')
    assert body['runBy'] == f'{DRAFTING}:mine'


def test_req10_a_verdict_from_another_session_than_the_archive_s_is_refused(audit_env):
    story = audit_story(audit_env)
    task = first_pass_task(story)
    body = started(audit_env, task, 'claimed')
    write_iteration_row(audit_env, 'claimed', body['runBy'], body['commit'])
    archive_submission(task, 'actual', state='working')

    response = verdict(audit_env, task, 'claimed', 'Fail')
    assert response.status_code == 409 and error(response) == 'session-not-in-archive'
    response = verdict(audit_env, task, 'actual', 'Fail')
    assert response.status_code == 409 and error(response) == 'session-mismatch'
    assert records(story)[0].outcome == 'open'

    archive_submission(task, 'claimed', state='working')
    assert verdict(audit_env, task, 'claimed', 'Fail').status_code == 200


def test_req10_the_pass_records_read_lists_every_record_with_its_outcome(audit_env):
    story = audit_story(audit_env)
    task = first_pass_task(story)
    started(audit_env, task, 'a1')
    body, response = run_pass(audit_env, task, 'a2', 'Fail')
    assert response.status_code == 200
    rows = Client().get(f'/work-items/{story}/pass-records').json()
    assert [(r['taskId'], r['outcome']) for r in rows] == [(str(task), 'Abandoned'), (str(task), 'Fail')]
    assert rows[1]['runBy'] == body['runBy'] and rows[1]['commit'] == body['commit']
    log = (audit_env.main / RECORD_PATH).read_text()
    assert body['runBy'] in log and body['commit'] in log


# --------------------------------------------------------------------- REQ-13

def test_req13_pass_is_refused_while_a_task_of_the_story_is_open(audit_env):
    story = audit_story(audit_env)
    task = first_pass_task(story)
    decision = make('task', 'Open decision: retention', parent=task, status='ready')
    _, response = run_pass(audit_env, task, 'p', 'Pass')
    assert response.status_code == 409 and error(response) == 'tasks-not-done'
    assert response.json()['tasks'] == [str(decision)]
    assert item(story).status != 'done'


def test_req13_pass_is_refused_for_a_document_changed_after_c(audit_env):
    story = audit_story(audit_env)
    task = first_pass_task(story)
    body = started(audit_env, task, 'p')
    agent_write(audit_env, audit_env.drafting.token, 'p', PRD_PATH, b'# PRD\n\nfixed by the pass\n')
    write_iteration_row(audit_env, 'p', body['runBy'], body['commit'])

    response = verdict(audit_env, task, 'p', 'Pass')
    assert response.status_code == 409 and error(response) == 'documents-changed-since-pass'
    assert [d['artifactId'] for d in response.json()['documents']] == [str(audit_env.prd.id)]
    assert verdict(audit_env, task, 'p', 'Fail').status_code == 200


def test_req13_any_verdict_needs_run_by_and_commit_c_in_the_audit_record(audit_env):
    story = audit_story(audit_env)
    task = first_pass_task(story)
    body = started(audit_env, task, 'p')
    response = verdict(audit_env, task, 'p', 'Pass')
    assert response.status_code == 409 and error(response) == 'audit-record-incomplete'
    assert verdict(audit_env, task, 'p', 'Fail').status_code == 409
    write_iteration_row(audit_env, 'p', 'someone else', body['commit'])
    response = verdict(audit_env, task, 'p', 'Pass')
    assert error(response) == 'audit-record-incomplete' and response.json()['missing'] == ['Run by']


def test_req13_req15_a_clean_pass_completes_the_story_once(audit_env):
    story = audit_story(audit_env)
    task = first_pass_task(story)
    _, response = run_pass(audit_env, task, 'p', 'Pass')
    assert response.status_code == 200 and response.json()['outcome'] == 'Pass'

    assert item(story).status == 'done' and item(task).status == 'done'
    assert item(story).history.filter(field='status', new_value='done').get().actor == 'platform:core'
    assert item(task).history.filter(field='status', new_value='done').get().actor == 'platform:core'
    again = verdict(audit_env, task, 'p', 'Pass')
    assert again.status_code == 200 and again.json() == response.json()
    conflict = verdict(audit_env, task, 'p', 'Fail')
    assert conflict.status_code == 409 and error(conflict) == 'verdict-conflict'
    assert len(pass_tasks(story)) == 1
    _assert_inv03()


def test_req13_after_a_refused_and_a_failed_pass_the_next_pass_records_pass(audit_env):
    story = audit_story(audit_env)
    _remediation_with_session(audit_env, story, audit_env.prd, 'remediator')
    task = first_pass_task(story)
    assert start(audit_env, task, 'remediator').status_code == 409

    second = pass_tasks(story)[-1].id
    move(second, 'in-progress')
    body, response = run_pass(audit_env, second, 'p2', 'Fail')
    assert response.status_code == 200
    move(second, 'done')  # the session's `completed`: allowed with a verdict

    third = pass_tasks(story)[-1].id
    assert item(third).status == 'ready'
    move(third, 'in-progress')
    _, response = run_pass(audit_env, third, 'p3', 'Pass', kind='verification', previousCommit=body['commit'])
    assert response.status_code == 200 and item(story).status == 'done'
    assert [r.outcome for r in records(story)] == ['Refused', 'Fail', 'Pass']
    _assert_inv03()


def _assert_inv03():
    for story in WorkItem.objects.filter(type__endswith='lifecycleStep6'):
        has_pass = PassRecord.objects.filter(story=story, outcome='Pass').exists()
        assert (story.status == 'done') == has_pass


# --------------------------------------------------------------------- REQ-14

def test_req14_fail_with_an_open_decision_creates_a_waiting_pass_that_readies_when_answered(audit_env):
    story = audit_story(audit_env)
    task = first_pass_task(story)
    decision = make('task', 'Open decision: retention', parent=task, status='ready')

    _, response = run_pass(audit_env, task, 'p', 'Fail')
    assert response.status_code == 200
    following = pass_tasks(story)[-1]
    assert following.id != task and following.status == 'waiting-on-dependency'
    assert blockers_of(following.id) == {decision}
    assert open_pass_task_count(story) == 2  # the failed pass task stays until its session reports

    move(decision, 'in-progress', 'done')
    assert item(following.id).status == 'ready'


def test_req14_fail_with_no_open_task_creates_a_ready_pass(audit_env):
    story = audit_story(audit_env)
    task = first_pass_task(story)
    _, response = run_pass(audit_env, task, 'p', 'Fail')
    assert response.status_code == 200
    following = pass_tasks(story)[-1]
    assert following.status == 'ready' and following.assignee_agent_id == DRAFTING


def test_req14_a_pass_task_that_fails_with_its_record_open_abandons_it(audit_env):
    story = audit_story(audit_env)
    task = first_pass_task(story)
    body = started(audit_env, task, 'crashed')
    move(task, 'failed')
    assert PassRecord.objects.get(id=body['id']).outcome == 'Abandoned'
    assert len(pass_tasks(story)) == 2 and open_pass_task_count(story) == 1


def test_req14_a_project_without_pm_drafting_agent_gets_no_next_pass_task_on_any_path(audit_env, monkeypatch):
    # v8.2 Build Decision 2: where responsible_agent_for returns None, Core
    # creates no next pass task after Fail, Refused or Abandoned; each
    # outcome itself is still recorded.
    story = audit_story(audit_env)
    monkeypatch.setattr(audit_story_rules, 'responsible_agent_for', lambda project: None)

    def by_hand(name):
        task = make('task', name, parent=story, agent=DRAFTING, status='ready')
        move(task, 'in-progress')
        return task

    # Fail.
    first = first_pass_task(story)
    _, response = run_pass(audit_env, first, 'p', 'Fail')
    assert response.status_code == 200
    assert [t.id for t in pass_tasks(story)] == [first]

    # Refused: the session remediated an audited document.
    _remediation_with_session(audit_env, story, audit_env.prd, 'remediator')
    refused = by_hand('audit-pass: v9 stage 1 (refused)')
    response = start(audit_env, refused, 'remediator')
    assert response.status_code == 409 and error(response) == 'session-authored-document'
    assert response.json()['nextTaskId'] is None
    assert [t.id for t in pass_tasks(story)] == [first, refused]

    # Abandoned: the task fails with its record open.
    crashed = by_hand('audit-pass: v9 stage 1 (crashed)')
    body = started(audit_env, crashed, 'crashed')
    move(crashed, 'failed')
    assert PassRecord.objects.get(id=body['id']).outcome == 'Abandoned'
    assert [t.id for t in pass_tasks(story)] == [first, refused, crashed]


# --------------------------------------------------------------------- INV-01

def test_inv01_the_database_holds_at_most_one_open_record_per_story(audit_env):
    story = audit_story(audit_env)
    task = first_pass_task(story)
    PassRecord.objects.create(story_id=story, task_id=task)
    with pytest.raises(IntegrityError, match='uq_pass_record_one_open_per_story'):
        with transaction.atomic():
            PassRecord.objects.create(story_id=story, task_id=task)


def test_the_routes_refuse_a_credential_without_the_status_scope(audit_env):
    from artifacts.models import LibraryCredential

    story = audit_story(audit_env)
    task = first_pass_task(story)
    LibraryCredential.objects.filter(pk=audit_env.drafting.id).update(scopes=['register', 'merge'])
    assert start(audit_env, task, 's').status_code == 403
    assert verdict(audit_env, task, 's', 'Pass').status_code == 403


def test_the_body_takes_only_the_named_keys(audit_env):
    story = audit_story(audit_env)
    task = first_pass_task(story)
    response = Client().post(f'/work-items/{task}/start-pass', data=json.dumps({'sessionId': 's', 'kind': 'full',
                             'model': MODEL, 'commit': 'abc'}), content_type='application/json',
                             headers={'Authorization': f'Bearer {audit_env.drafting.token}'})
    assert response.status_code == 400 and error(response) == 'unknown-keys'

