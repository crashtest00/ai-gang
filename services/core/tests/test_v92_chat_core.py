"""
v9.2 Chat Panel, Core's side: REQ-02 (Core relays a chat session through
the library API), REQ-05 (the per-session ``chat`` token) and REQ-06 (a
session ends cleanly and is bounded), through Core's real routes, against
the test Redis, with a stub chat process (``tests/chat_core_support.py``) in
place of the PM Agents container's.

The idle and live bounds are test-only values, 3 and 2 seconds, set through
the settings, so REQ-06's waits take seconds, not minutes. "Four thirds of
the idle bound" is REQ-06's own bound on when an idle session has ended.
"""

from __future__ import annotations

import json
import threading
import time
import uuid

import pytest
from django.test import Client

from artifacts.models import LibraryCredential
from library import chat
from tests.chat_core_support import (
    URL, EventReader, StubChatProcess, events, interrupt, listed, send, start, stop,
)
from tests.test_library_access_support import AGENT, bearer, issue, new_prd, write_incoming
from tests.test_v82_audit_story_support import audit_env  # noqa: F401 - a fixture
from tests.test_library_app_support import (  # noqa: F401 - lib and committed_lib are fixtures
    REPO, committed_lib, csrf, doc_url, git, git_ref, import_folder, lib, person, record_for,
)

IDLE = 3
LIVE = 2
# REQ-06: an idle session has ended by four thirds of the idle bound; the
# slack covers the stub's and the test's polling, and stays below a third of
# IDLE, so one refresh after a close would exceed it.
SLACK = 0.5
IDLE_BOUND = IDLE * 4 / 3 + SLACK


def _configure(settings, monkeypatch, env):
    settings.LIBRARY_CHAT_IDLE_SECONDS = IDLE
    settings.LIBRARY_CHAT_LIVE_SECONDS = LIVE
    settings.LIBRARY_CHAT_MAX_SESSIONS = 2
    monkeypatch.setattr(chat, 'START_WAIT_SECONDS', 5)
    monkeypatch.setattr(chat, '_clients', {})
    import_folder(env, {'a.md': b'# A\n', 'b.md': b'# B\n'})
    env.stubs = []

    def stub(**kwargs) -> StubChatProcess:
        process = StubChatProcess(settings.REDIS_URL, **kwargs).start()
        env.stubs.append(process)
        return process

    env.stub = stub
    return env


@pytest.fixture
def env(lib, settings, monkeypatch):
    env = _configure(settings, monkeypatch, lib)
    yield env
    for process in env.stubs:
        process.kill()


@pytest.fixture
def committed_env(committed_lib, settings, monkeypatch):
    env = _configure(settings, monkeypatch, committed_lib)
    yield env
    for process in env.stubs:
        process.kill()


def alice():
    client = person('alice')
    return client, csrf(client)


def started(client, token, body=None) -> str:
    response = start(client, token, body)
    assert response.status_code == 201, response.content
    return response.json()['sessionId']


def probe(token: str) -> int:
    """A cheap call a ``chat`` token may make: Core's status call on an
    artifact that does not exist. 404 while the token lives, 401 once it is
    dead."""
    response = Client(enforce_csrf_checks=True).post(
        f'/artifacts/{uuid.uuid4()}/metadata', data=json.dumps({'status': 'Draft'}),
        content_type='application/json', headers=bearer(token))
    return response.status_code


def credential_of(session_id: str, redis_client) -> LibraryCredential:
    return LibraryCredential.objects.get(pk=redis_client.hget(chat.record_key(session_id), 'credentialId'))


def wait_until(predicate, timeout: float) -> bool:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if predicate():
            return True
        time.sleep(0.1)
    return predicate()


# =========================================================== REQ-02: the relay

def test_req02_the_whole_flow_uses_only_the_chat_routes_and_the_two_streams(env, redis_client):
    process = env.stub()
    client, token = alice()

    session_id = started(client, token)
    assert listed(client) == [session_id]
    start_command = next(c for c in process.commands if c['type'] == 'start')
    assert start_command == {'type': 'start', 'sessionId': session_id, 'repo': REPO,
                             'token': process.token(session_id), 'idleSeconds': str(IDLE),
                             'liveSeconds': str(LIVE)}
    # The chat process deleted the start entry, which carries the token.
    assert not [f for _id, f in redis_client.xrange(chat.COMMAND_STREAM) if f['type'] == 'start']

    reader = EventReader(events(client, session_id))
    assert send(client, token, session_id, 'hello').status_code == 202
    reply = reader.take(3)
    assert [e['data'] for e in reply] == [
        {'type': 'text', 'text': 'You wrote: hello. '}, {'type': 'text', 'text': 'That is the whole reply.'},
        {'type': 'turn_end'}]
    assert [e['id'] for e in reply] == [i for i, _f in redis_client.xrange(chat.events_key(session_id))]

    assert interrupt(client, token, session_id).status_code == 202
    assert reader.next()['data'] == {'type': 'turn_end', 'reason': 'interrupted'}
    assert send(client, token, session_id, 'again').status_code == 202
    assert reader.take(3)[-1]['data'] == {'type': 'turn_end'}

    response = stop(client, token, session_id)
    assert response.status_code == 200, response.content
    assert listed(client) == []
    assert process.wait_for(lambda: process.ended.get(session_id) == 'stopped')
    reader.finished.wait(5)
    assert [c['type'] for c in process.commands] == ['start', 'message', 'interrupt', 'message', 'stop']
    for key in (chat.record_key(session_id), chat.events_key(session_id), chat.attached_key(session_id)):
        assert not redis_client.exists(key), key


def test_req02_a_reply_streams_before_it_finishes(env):
    process = env.stub(hold_replies=True)
    client, token = alice()
    session_id = started(client, token)
    reader = EventReader(events(client, session_id))

    send(client, token, session_id, 'a long one')
    first = reader.next()
    assert first['data'] == {'type': 'text', 'text': 'You wrote: a long one. '}
    assert reader.events.empty()  # the turn has not ended

    process.release.set()
    assert [e['data']['type'] for e in reader.take(2)] == ['text', 'turn_end']
    reader.close()


def test_req02_another_persons_calls_for_the_session_answer_404(env):
    env.stub()
    client, token = alice()
    session_id = started(client, token)
    bob = person('bob')
    bob_token = csrf(bob)

    assert events(bob, session_id).status_code == 404
    assert send(bob, bob_token, session_id, 'hi').status_code == 404
    assert interrupt(bob, bob_token, session_id).status_code == 404
    assert stop(bob, bob_token, session_id).status_code == 404
    assert listed(bob) == []
    assert listed(client) == [session_id]
    assert send(client, token, session_id, 'still mine').status_code == 202


def test_req02_a_reconnect_with_last_event_id_resumes_after_it_and_repeats_none(env):
    env.stub()
    client, token = alice()
    session_id = started(client, token)
    reader = EventReader(events(client, session_id))
    send(client, token, session_id, 'one')
    first_three = reader.take(3)
    reader.close()

    send(client, token, session_id, 'two')
    resumed = EventReader(events(client, session_id, last_event_id=first_three[1]['id']))
    after = resumed.take(4)
    resumed.close()
    assert [e['id'] for e in after][0] == first_three[2]['id']
    assert [e['data'].get('text') for e in after[1:3]] == ['You wrote: two. ', 'That is the whole reply.']
    assert resumed.events.empty()

    # Without Last-Event-ID, the stream starts at the session's first event.
    fresh = EventReader(events(client, session_id))
    whole = fresh.take(6)
    fresh.close()
    assert [e['id'] for e in whole] == [e['id'] for e in first_three] + [e['id'] for e in after[1:]]
    assert len({e['id'] for e in whole}) == 6


def test_req02_a_malformed_last_event_id_is_refused_400(env):
    env.stub()
    client, token = alice()
    session_id = started(client, token)
    assert events(client, session_id, last_event_id='not-an-id').status_code == 400


def test_req02_an_agent_token_is_refused_403_and_a_session_call_needs_its_csrf_token(env):
    process = env.stub()
    client, token = alice()
    session_id = started(client, token)
    agent = issue(AGENT)
    chat_token = process.token(session_id)
    caller = Client(enforce_csrf_checks=True)

    for bearer_token in (agent.token, chat_token):
        assert caller.get(URL, headers=bearer(bearer_token)).status_code == 403
        assert caller.post(URL, data='{}', content_type='application/json',
                           headers=bearer(bearer_token)).status_code == 403
        assert caller.get(f'{URL}/{session_id}/events', headers=bearer(bearer_token)).status_code == 403
        assert caller.delete(f'{URL}/{session_id}', headers=bearer(bearer_token)).status_code == 403
    assert Client().get(URL).status_code == 401

    no_csrf = client.post(URL, data='{}', content_type='application/json')
    assert no_csrf.status_code == 403
    assert client.post(f'{URL}/{session_id}/messages', data=json.dumps({'text': 'x'}),
                       content_type='application/json').status_code == 403
    assert client.delete(f'{URL}/{session_id}').status_code == 403
    assert listed(client) == [session_id]


def test_req02_a_start_names_its_repository_or_takes_the_only_one(env):
    env.stub()
    client, token = alice()
    assert start(client, token, {'repo': 'no-such-repo'}).status_code == 404
    assert start(client, token, {'repo': '../etc'}).status_code in (400, 404)
    assert start(client, token, {'repo': REPO, 'model': 'x'}).status_code == 400
    response = start(client, token, {'repo': REPO})
    assert response.status_code == 201 and response.json()['repo'] == REPO
    response = start(client, token)
    assert response.status_code == 201 and response.json()['repo'] == REPO


def test_req02_a_message_needs_text(env):
    env.stub()
    client, token = alice()
    session_id = started(client, token)
    for body in ({}, {'text': ''}, {'text': 3}, {'text': 'x', 'actor': 'bob'}):
        response = client.post(f'{URL}/{session_id}/messages', data=json.dumps(body),
                               content_type='application/json', headers={'X-CSRFToken': token})
        assert response.status_code == 400, body


# ===================================================== REQ-05: the chat token

def test_req05_a_start_issues_a_chat_credential_with_merge_and_status_and_records_the_session(env, redis_client):
    env.stub()
    client, token = alice()
    session_id = started(client, token)

    credential = credential_of(session_id, redis_client)
    assert (credential.credential_class, credential.name, sorted(credential.scopes)) == (
        'chat', 'library-chat', ['merge', 'status'])
    record = redis_client.hgetall(chat.record_key(session_id))
    assert {k: record[k] for k in ('sessionId', 'username', 'repo', 'answered')} == {
        'sessionId': session_id, 'username': 'alice', 'repo': REPO, 'answered': '1'}
    assert redis_client.get(chat.credential_key(credential.id)) == session_id


def _trailers(env, rev: str) -> tuple[str, str]:
    return (git(env.main, 'log', '-1', '--format=%(trailers:key=Actor,valueonly)', rev).strip(),
            git(env.main, 'log', '-1', '--format=%(trailers:key=On-behalf-of,valueonly)', rev).strip())


def _snapshot(env) -> str:
    """The merge's snapshot commit, which the work branch's reflog keeps."""
    for line in git(env.main, 'log', '-g', '--format=%H %s', 'refs/heads/work').splitlines():
        sha, _, subject = line.partition(' ')
        if subject == 'Library working tree':
            return sha
    raise AssertionError('no snapshot commit')


def test_req05_a_merge_with_the_token_names_the_chat_session_and_the_person_in_both_commits(env):
    process = env.stub()
    client, token = alice()
    session_id = started(client, token)
    (env.tree / 'strategy' / 'chat.md').write_bytes(b'# Written by the chat agent\n')

    response = Client(enforce_csrf_checks=True).post(
        '/api/merge', data=json.dumps({'sessionId': 'not-the-chat-session'}), content_type='application/json',
        headers=bearer(process.token(session_id)))

    assert response.status_code == 200, response.content
    actor = f'library-chat:{session_id}'
    assert response.json()['actor'] == actor
    assert _trailers(env, 'main') == (actor, 'alice')
    assert _trailers(env, _snapshot(env)) == (actor, 'alice')
    assert record_for('strategy/chat.md').uploaded_by == actor


def test_req05_a_chat_merge_may_omit_session_id(env):
    process = env.stub()
    client, token = alice()
    session_id = started(client, token)
    (env.tree / 'strategy' / 'chat.md').write_bytes(b'# x\n')
    response = Client(enforce_csrf_checks=True).post('/api/merge', data='{}', content_type='application/json',
                                                     headers=bearer(process.token(session_id)))
    assert response.status_code == 200, response.content
    assert _trailers(env, 'main') == (f'library-chat:{session_id}', 'alice')


def test_req05_no_other_callers_merge_gains_the_trailer(env):
    client, token = alice()
    (env.tree / 'strategy' / 'person.md').write_bytes(b'# by a person\n')
    assert client.post('/api/merge', data='{}', content_type='application/json',
                       headers={'X-CSRFToken': token}).status_code == 200
    assert _trailers(env, 'main') == ('alice', '')

    agent = issue(AGENT)
    (env.tree / 'strategy' / 'agent.md').write_bytes(b'# by an agent\n')
    assert Client().post('/api/merge', data=json.dumps({'sessionId': 's-1'}), content_type='application/json',
                         headers=bearer(agent.token)).status_code == 200
    assert _trailers(env, 'main') == (f'{AGENT}:s-1', '')


def test_req05_a_status_set_with_the_token_records_the_chat_sessions_actor(env):
    process = env.stub()
    client, token = alice()
    session_id = started(client, token)
    document = record_for('strategy/a.md')
    chat_token = process.token(session_id)

    def status_call(body):
        return Client(enforce_csrf_checks=True).post(
            f'/artifacts/{document.id}/metadata', data=json.dumps(body), content_type='application/json',
            headers=bearer(chat_token))

    response = status_call({'type': 'Feature Specification', 'governingPrd': new_prd(),
                            'status': 'Draft', 'sessionId': 'not-mine'})
    assert response.status_code == 200, response.content
    assert status_call({'status': 'WIP'}).status_code == 200
    assert status_call({'status': 'Ready for Audit', 'sessionId': 'other'}).status_code == 200
    history = Client().get(f'/artifacts/{document.id}', {'record': 'true'}).json()['statusHistory']
    assert [(h['newStatus'], h['actor']) for h in history] == [
        ('Draft', f'library-chat:{session_id}'), ('WIP', f'library-chat:{session_id}'),
        ('Ready for Audit', f'library-chat:{session_id}')]


def test_req05_the_token_cannot_save_a_document_or_register_a_file(env):
    process = env.stub()
    client, token = alice()
    session_id = started(client, token)
    chat_token = process.token(session_id)
    caller = Client(enforce_csrf_checks=True)

    saved = caller.put(doc_url(git_ref('strategy/a.md')), data=b'# changed\n',
                       content_type='application/octet-stream', headers={**bearer(chat_token), 'If-Match': '"x"'})
    assert saved.status_code == 403
    incoming = write_incoming(env, 'library-chat', 'x.md')
    registered = caller.post('/artifacts/register', data=json.dumps({'incomingPath': incoming,
                                                                     'originalFilename': 'x.md',
                                                                     'sessionId': 's'}),
                             content_type='application/json', headers=bearer(chat_token))
    assert registered.status_code == 403
    assert caller.get('/api/documents', headers=bearer(chat_token)).status_code == 403


def test_req05_the_token_stops_working_once_the_session_ends(env, redis_client):
    process = env.stub()
    client, token = alice()
    session_id = started(client, token)
    chat_token = process.token(session_id)
    assert probe(chat_token) == 404
    credential = credential_of(session_id, redis_client)

    assert stop(client, token, session_id).status_code == 200

    # Revoked at once, before the token's next call.
    credential.refresh_from_db()
    assert credential.revoked_at is not None
    assert probe(chat_token) == 401


# ============================================= REQ-06: ends and the session bound

def test_req06_a_closed_events_stream_ends_the_session_within_four_thirds_of_the_idle_bound(env, redis_client):
    process = env.stub()
    client, token = alice()
    session_id = started(client, token)
    chat_token = process.token(session_id)
    credential = credential_of(session_id, redis_client)
    reader = EventReader(events(client, session_id))
    time.sleep(IDLE)  # held open past the idle bound: the session lives
    assert probe(chat_token) == 404

    # Closed just after a refresh's comment, the worst case for a refresh
    # that lands after the close; measured from the close call itself.
    reader.wait_for_comment()
    closed_at = reader.close()
    # No refresh after the close: the attached key expires within IDLE of it.
    ttl_ms = redis_client.pttl(chat.attached_key(session_id))
    assert ttl_ms == -2 or time.monotonic() + ttl_ms / 1000 <= closed_at + IDLE + 0.1
    assert probe(chat_token) == 404

    assert process.wait_for(lambda: process.ended.get(session_id) == 'idle',
                            closed_at + IDLE_BOUND - time.monotonic())
    assert time.monotonic() - closed_at <= IDLE_BOUND
    assert probe(chat_token) == 401
    credential.refresh_from_db()
    assert credential.revoked_at is not None
    assert listed(client) == []


def test_req06_an_open_events_stream_keeps_the_session_live_past_the_idle_bound(env, redis_client):
    process = env.stub()
    client, token = alice()
    session_id = started(client, token)
    reader = EventReader(events(client, session_id))

    time.sleep(IDLE * 2)

    assert session_id not in process.ended
    assert probe(process.token(session_id)) == 404
    assert redis_client.ttl(chat.attached_key(session_id)) > 0
    assert reader.comments >= 3  # a comment line at each refresh
    reader.close()


def test_req06_a_session_whose_events_are_never_opened_ends_after_the_idle_bound(env, redis_client):
    """Also the case where Core's api stops: nothing refreshes the attached
    key, and the chat process ends the session on its own."""
    process = env.stub()
    client, token = alice()
    session_id = started(client, token)
    chat_token = process.token(session_id)
    assert redis_client.ttl(chat.attached_key(session_id)) <= IDLE

    assert process.wait_for(lambda: process.ended.get(session_id) == 'idle', IDLE_BOUND)
    assert not redis_client.exists(chat.attached_key(session_id))
    assert probe(chat_token) == 401
    assert listed(client) == []


def test_req06_a_third_session_is_refused_409_with_a_reason(env):
    env.stub()
    client, token = alice()
    started(client, token)
    started(client, token)

    response = start(client, token)

    assert response.status_code == 409
    assert 'end one to start another' in response.json()['error']
    assert len(listed(client)) == 2
    assert LibraryCredential.objects.filter(credential_class='chat').count() == 2
    # Another person's sessions do not count against alice's.
    bob = person('bob')
    assert start(bob, csrf(bob)).status_code == 201


def test_req06_a_pending_start_is_counted_and_is_neither_listed_nor_deleted(committed_env, redis_client):
    env = committed_env
    process = env.stub()
    client, token = alice()
    first = started(client, token)
    process.start_delay = 2.0
    pending = {}

    def second_start():
        from django.db import connection
        try:
            pending['response'] = start(client, token)
        finally:
            connection.close()  # this thread's own connection, so the test database can be dropped

    thread = threading.Thread(target=second_start)
    thread.start()
    assert wait_until(lambda: len(redis_client.smembers(chat.person_key('alice'))) == 2, 5)

    assert listed(client) == [first]  # pending: not listed, not deleted
    assert len(redis_client.smembers(chat.person_key('alice'))) == 2
    process.start_delay = 0
    third = start(client, token)
    assert third.status_code == 409  # pending: counted

    thread.join(10)
    assert pending['response'].status_code == 201
    assert sorted(listed(client)) == sorted([first, pending['response'].json()['sessionId']])


def test_req06_a_start_is_answered_once_the_live_key_exists(env, redis_client):
    env.stub(start_delay=1.0)
    client, token = alice()
    began = time.monotonic()
    session_id = started(client, token)
    assert time.monotonic() - began >= 1.0
    assert redis_client.exists(chat.live_key(session_id))


def test_req06_a_start_no_live_key_answers_in_time_is_503_revoked_and_unrecorded(env, redis_client, monkeypatch):
    process = env.stub(answer_starts=False)
    monkeypatch.setattr(chat, 'START_WAIT_SECONDS', 1)
    client, token = alice()

    response = start(client, token)

    assert response.status_code == 503
    credential = LibraryCredential.objects.get(credential_class='chat')
    assert credential.revoked_at is not None
    assert listed(client) == []
    assert redis_client.smembers(chat.person_key('alice')) == set()
    assert not list(redis_client.scan_iter('vertair:chat:session:*'))
    session_id = process.commands[0]['sessionId']
    assert process.wait_for(lambda: [c['type'] for c in process.commands] == ['start', 'stop'])
    assert not redis_client.exists(chat.events_key(session_id))


def test_req06_a_container_restart_ends_every_session_and_a_new_one_starts(env, redis_client):
    process = env.stub()
    client, token = alice()
    sessions = [started(client, token), started(client, token)]
    tokens = [process.token(s) for s in sessions]

    process.kill()
    env.stub(purge=True)

    assert [probe(t) for t in tokens] == [401, 401]
    assert listed(client) == []
    assert started(client, token) not in sessions


def test_req06_a_stopped_container_s_live_key_expires_and_the_token_is_revoked(env, redis_client):
    process = env.stub()
    client, token = alice()
    session_id = started(client, token)
    chat_token = process.token(session_id)
    credential = credential_of(session_id, redis_client)

    process.kill()
    assert probe(chat_token) == 404  # the live key has not yet expired
    assert wait_until(lambda: not redis_client.exists(chat.live_key(session_id)), LIVE + 1.5)

    assert probe(chat_token) == 401
    credential.refresh_from_db()
    assert credential.revoked_at is not None
    assert not redis_client.exists(chat.record_key(session_id))
    assert listed(client) == []


def test_req06_a_crashed_tool_shows_its_error_and_ends_the_session(env, redis_client):
    process = env.stub()
    client, token = alice()
    session_id = started(client, token)
    chat_token = process.token(session_id)
    reader = EventReader(events(client, session_id))

    process.crash(session_id)

    assert reader.next()['data'] == {'type': 'error', 'message': 'the tool exited unexpectedly'}
    assert reader.finished.wait(5)  # the stream ends with the session
    assert probe(chat_token) == 401
    assert listed(client) == []
    assert send(client, token, session_id, 'hello?').status_code == 404


def test_req06_a_token_whose_record_is_gone_answers_401_and_is_revoked(env, redis_client):
    process = env.stub()
    client, token = alice()
    session_id = started(client, token)
    chat_token = process.token(session_id)
    credential = credential_of(session_id, redis_client)

    redis_client.delete(chat.record_key(session_id))

    assert probe(chat_token) == 401
    credential.refresh_from_db()
    assert credential.revoked_at is not None


def test_req06_when_redis_cannot_be_read_a_chat_token_is_refused_401_and_not_revoked(env, redis_client, settings):
    process = env.stub()
    client, token = alice()
    session_id = started(client, token)
    chat_token = process.token(session_id)
    credential = credential_of(session_id, redis_client)

    original = settings.REDIS_URL
    settings.REDIS_URL = 'redis://127.0.0.1:1'
    assert probe(chat_token) == 401
    credential.refresh_from_db()
    assert credential.revoked_at is None

    settings.REDIS_URL = original
    assert probe(chat_token) == 404


def test_req06_a_dead_token_answers_401_on_every_route_that_takes_it(env, redis_client):
    process = env.stub()
    client, token = alice()
    session_id = started(client, token)
    chat_token = process.token(session_id)
    stop(client, token, session_id)
    caller = Client(enforce_csrf_checks=True)

    assert caller.post('/api/merge', data='{}', content_type='application/json',
                       headers=bearer(chat_token)).status_code == 401
    assert probe(chat_token) == 401
    assert caller.post('/artifacts/register', data='{}', content_type='application/json',
                       headers=bearer(chat_token)).status_code == 401
    assert caller.post(f'/work-items/{uuid.uuid4()}/start-pass', data='{}', content_type='application/json',
                       headers=bearer(chat_token)).status_code == 401


def test_req06_the_start_writes_the_record_and_attached_key_before_the_start_command(env, redis_client):
    """REQ-06's order: when the chat process reads the start, the record
    and the attached key already exist, and the record is not yet
    answered."""
    seen = {}

    class Observing(StubChatProcess):
        def _command(self, entry_id, fields):
            if fields.get('type') == 'start':
                sid = fields['sessionId']
                seen['record'] = self.client.hgetall(chat.record_key(sid))
                seen['attached'] = self.client.exists(chat.attached_key(sid))
            super()._command(entry_id, fields)

    from django.conf import settings
    process = Observing(settings.REDIS_URL).start()
    env.stubs.append(process)
    client, token = alice()
    session_id = started(client, token)

    assert seen['record']['answered'] == '0' and seen['record']['sessionId'] == session_id
    assert seen['attached'] == 1
    assert redis_client.hget(chat.record_key(session_id), 'answered') == '1'


def test_req05_the_audit_pass_calls_refuse_a_live_token_not_assigned_to_caller(audit_env, settings, monkeypatch):
    """No task is ever assigned to ``library-chat`` (REQ-08), so an
    audit-pass task refuses the token 403; an id that is no task is 404."""
    from tests.test_v82_audit_story_support import audit_story, first_pass_task, start as start_pass

    settings.LIBRARY_CHAT_IDLE_SECONDS, settings.LIBRARY_CHAT_LIVE_SECONDS = IDLE, LIVE
    monkeypatch.setattr(chat, '_clients', {})
    process = StubChatProcess(settings.REDIS_URL).start()
    try:
        client, token = alice()
        chat_token = process.token(started(client, token))
        task = first_pass_task(audit_story(audit_env))

        response = start_pass(audit_env, task, 's', token=chat_token)
        assert response.status_code == 403 and response.json()['error'] == 'not-assigned-to-caller'
        response = start_pass(audit_env, uuid.uuid4(), 's', token=chat_token)
        assert response.status_code == 404
    finally:
        process.kill()
