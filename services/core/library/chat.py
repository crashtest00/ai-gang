"""
Chat sessions, relayed by Core — Chat Panel REQ-02, REQ-05, REQ-06 (Core's
side). JSON on Core's origin, under ``/api``, authenticated as every library
API call is (``library.auth``): a person's session, with an agent token
refused 403 and each state-changing call carrying Django's CSRF token.

  POST   /api/chat/sessions                 start a session; body ``{"repo"?}``
  GET    /api/chat/sessions                 the person's live sessions
  POST   /api/chat/sessions/<id>/messages   send text; body ``{"text"}``
  POST   /api/chat/sessions/<id>/interrupt  end the current turn
  DELETE /api/chat/sessions/<id>            stop the session
  GET    /api/chat/sessions/<id>/events     the session's events, as
                                            server-sent events

A session belongs to the person who started it; any other person's call for
it answers 404.

**Where a session lives.** Core never reaches the chat process, which runs
in the PM Agents container; both meet in Redis (the one ``REDIS_URL``
names):

- ``vertair:chat:commands`` — the one command stream Core writes and the chat
  process reads. Each entry has ``type`` (``start``, ``message``,
  ``interrupt``, ``stop``) and ``sessionId``; a start adds ``repo``,
  ``token``, ``idleSeconds`` and ``liveSeconds``, and a message ``text``.
- ``vertair:chat:events:<sessionId>`` — one event stream per session, which
  the chat process writes. Core creates it, empty, with the record, and
  deletes it with the record.
- ``vertair:chat:session:<sessionId>`` — the session's record, a hash:
  ``sessionId``, ``username``, ``repo``, ``credentialId``, ``startedAt``
  and ``answered`` (``0`` until Core answers the start, then ``1``). Kept in
  Redis, not in a table (REQ-05).
- ``vertair:chat:credential:<credentialId>`` — the session id of the
  credential's session, so Core finds the session from the credential.
- ``vertair:chat:person:<username>`` — the set of the person's session ids,
  which the list and the count read.
- ``vertair:chat:attached:<sessionId>`` — the attached key. Core writes it
  with the record and refreshes it while a browser holds the events stream
  open; it expires ``LIBRARY_CHAT_IDLE_SECONDS`` after its last refresh, and
  the chat process ends a session whose attached key is gone.
- ``vertair:chat:live:<sessionId>`` — the live key, which only the chat
  process writes, refreshes and deletes. Core reads it: a session is live
  from when Core answers its start until its live key is gone.

**A start** (REQ-06's order). Core issues the session's ``chat`` credential,
writes the record and the attached key (one Redis script, which also holds
the person to ``LIBRARY_CHAT_MAX_SESSIONS``), and sends the start command
carrying the token. It answers 201 with the session id once the live key
exists, and 503 if it does not exist within ``START_WAIT_SECONDS``: the
token is revoked, a stop is sent and the record is deleted.

**Dead records.** The list and the count skip an answered record whose live
key is gone, and delete it with its event stream, as a stop does. A record
whose start Core has not yet answered is counted while it is within
``START_WAIT_SECONDS`` of its ``startedAt``; once it is older, it is dead
too (its start can no longer be answered, as when Core's worker died during
the start), and is skipped and deleted as an answered record whose live key
is gone is.
"""

from __future__ import annotations

import json
from datetime import datetime
import logging
import re
import time
import uuid

import redis
from django.conf import settings
from django.http import JsonResponse, StreamingHttpResponse
from django.utils import timezone

from artifacts import credentials
from artifacts.models import CREDENTIAL_CLASS_CHAT

from . import gitrepo
from .views import _json_object, library_view

logger = logging.getLogger(__name__)

# Chat Panel REQ-05: every chat session's credential has this name, so its
# actor is ``library-chat:<sessionId>``.
CHAT_CREDENTIAL_NAME = 'library-chat'

COMMAND_STREAM = 'vertair:chat:commands'
COMMAND_START = 'start'
COMMAND_MESSAGE = 'message'
COMMAND_INTERRUPT = 'interrupt'
COMMAND_STOP = 'stop'

# REQ-06 and §4: a start is answered 503 when no live key exists this long
# after the start command was sent. The chat process ignores a start command
# written longer ago than this, since Core has already answered it.
START_WAIT_SECONDS = 30
START_POLL_SECONDS = 0.1
# The events stream's longest wait on Redis between checks that the session
# still lives (it is shorter when the attached key's refresh is due sooner).
EVENTS_POLL_SECONDS = 1.0

# A backstop on the command stream's length: the chat process deletes each
# entry it reads, so the stream holds only what it has not yet read.
COMMAND_STREAM_MAXLEN = 10000

START_KEYS = {'repo'}
MESSAGE_KEYS = {'text'}
STREAM_ID = re.compile(r'^\d+-\d+$')


def events_key(session_id: str) -> str:
    return f'vertair:chat:events:{session_id}'


def record_key(session_id: str) -> str:
    return f'vertair:chat:session:{session_id}'


def attached_key(session_id: str) -> str:
    return f'vertair:chat:attached:{session_id}'


def live_key(session_id: str) -> str:
    return f'vertair:chat:live:{session_id}'


def credential_key(credential_id) -> str:
    return f'vertair:chat:credential:{credential_id}'


def person_key(username: str) -> str:
    return f'vertair:chat:person:{username}'


class ChatUnavailable(Exception):
    """Redis cannot be read or written."""


# One script, so two starts by one person cannot both pass the count. The
# event stream is created empty (an entry added and deleted) so that the chat
# process can write with NOMKSTREAM, and an event written after a stop never
# makes a stream no record owns.
_ADMIT = """
if redis.call('SCARD', KEYS[1]) >= tonumber(ARGV[1]) then
  return 0
end
redis.call('SADD', KEYS[1], ARGV[2])
redis.call('HSET', KEYS[2], 'sessionId', ARGV[2], 'username', ARGV[3], 'repo', ARGV[4],
           'credentialId', ARGV[5], 'startedAt', ARGV[6], 'answered', '0')
redis.call('SET', KEYS[3], '1', 'EX', tonumber(ARGV[7]))
redis.call('SET', KEYS[4], ARGV[2])
local id = redis.call('XADD', KEYS[5], '*', 'type', 'created')
redis.call('XDEL', KEYS[5], id)
return 1
"""

_clients: dict[str, redis.Redis] = {}


def _client() -> redis.Redis:
    url = settings.REDIS_URL
    client = _clients.get(url)
    if client is None:
        client = redis.Redis.from_url(url, decode_responses=True, socket_connect_timeout=2,
                                      socket_timeout=EVENTS_POLL_SECONDS + 5)
        _clients[url] = client
    return client


def _delete(client: redis.Redis, record: dict) -> None:
    """Delete a session's record and everything Core keeps with it. The live
    key is the chat process's and is left to it."""
    session_id = record['sessionId']
    pipe = client.pipeline()
    pipe.delete(record_key(session_id), attached_key(session_id), events_key(session_id))
    if record.get('credentialId'):
        pipe.delete(credential_key(record['credentialId']))
    if record.get('username'):
        pipe.srem(person_key(record['username']), session_id)
    pipe.execute()


def _is_dead(client: redis.Redis, record: dict) -> bool:
    """An answered record whose live key is gone, or a record Core has not
    answered whose ``startedAt`` is more than ``START_WAIT_SECONDS`` ago."""
    if record.get('answered') == '1':
        return not client.exists(live_key(record['sessionId']))
    return _older_than_start_wait(record.get('startedAt'))


def _older_than_start_wait(started_at) -> bool:
    try:
        started = datetime.fromisoformat(started_at)
    except (TypeError, ValueError):
        return False
    if started.tzinfo is None:
        return False
    return (timezone.now() - started).total_seconds() > START_WAIT_SECONDS


def _person_records(client: redis.Redis, username: str) -> list[dict]:
    """The person's records, live and pending, deleting the dead ones and
    dropping ids whose record is gone."""
    records = []
    for session_id in sorted(client.smembers(person_key(username))):
        record = client.hgetall(record_key(session_id))
        if not record:
            client.srem(person_key(username), session_id)
        elif _is_dead(client, record):
            _delete(client, record)
        else:
            records.append(record)
    return records


def _owned_live(client: redis.Redis, username: str, session_id: str) -> dict | None:
    """The person's live session's record, or None (deleting it if dead)."""
    record = client.hgetall(record_key(session_id))
    if not record or record.get('username') != username or record.get('answered') != '1':
        return None
    if _is_dead(client, record):
        _delete(client, record)
        return None
    return record


def session_for_credential(credential_id) -> dict | None:
    """The record of the live session a ``chat`` credential belongs to, or
    None when its record or its live key is gone (REQ-06). Raises
    ``ChatUnavailable`` when Redis cannot be read. Called by
    ``credentials.authenticate`` on every call a ``chat`` token makes."""
    try:
        client = _client()
        session_id = client.get(credential_key(credential_id))
        if not session_id:
            return None
        record = client.hgetall(record_key(session_id))
        if not record or record.get('credentialId') != str(credential_id):
            return None
        if not client.exists(live_key(session_id)):
            if record.get('answered') == '1':
                _delete(client, record)
            return None
        return record
    except redis.RedisError as err:
        raise ChatUnavailable(str(err)) from err


def _unavailable(err) -> JsonResponse:
    logger.error('chat: cannot reach Redis: %s', err)
    return JsonResponse({'error': 'chat is unavailable: Core cannot reach Redis'}, status=503)


def _not_found(session_id) -> JsonResponse:
    return JsonResponse({'error': f'no live chat session {session_id}'}, status=404)


def _send(client: redis.Redis, command: str, session_id: str, **fields) -> str:
    return client.xadd(COMMAND_STREAM, {'type': command, 'sessionId': session_id, **fields},
                       maxlen=COMMAND_STREAM_MAXLEN, approximate=True)


def _listed(record: dict) -> dict:
    return {'sessionId': record['sessionId'], 'repo': record['repo'], 'startedAt': record['startedAt']}


# ------------------------------------------------------------------ routes

@library_view(['GET', 'POST'])
def sessions(request, caller):
    if request.method == 'POST':
        return _start(request, caller)
    try:
        records = _person_records(_client(), caller.username)
    except redis.RedisError as err:
        return _unavailable(err)
    live = sorted((r for r in records if r.get('answered') == '1'), key=lambda r: r['startedAt'])
    return JsonResponse({'sessions': [_listed(r) for r in live]})


def _start(request, caller) -> JsonResponse:
    try:
        body = _json_object(request)
    except ValueError as err:
        return JsonResponse({'error': str(err)}, status=400)
    unknown = set(body) - START_KEYS
    if unknown:
        return JsonResponse({'error': f'unknown keys: {sorted(unknown)}'}, status=400)
    name = body.get('repo')
    if name is None:
        repos = gitrepo.list_repos()
        if len(repos) != 1:
            return JsonResponse({'error': 'name the repository to work in, in repo', 'repos': repos}, status=400)
        name = repos[0]
    if not isinstance(name, str):
        return JsonResponse({'error': 'repo must be a string'}, status=400)
    try:
        repo = gitrepo.Repo(name)
    except gitrepo.BadPath as err:
        return JsonResponse({'error': str(err)}, status=400)
    if not repo.exists() or not repo.has_work_tree():
        return JsonResponse({'error': f'no library repository {name!r} with a working tree'}, status=404)

    limit = settings.LIBRARY_CHAT_MAX_SESSIONS
    refused = JsonResponse({'error': f'you have {limit} chat sessions, the most a person may have; '
                                     'end one to start another'}, status=409)
    username = caller.username
    try:
        client = _client()
        if len(_person_records(client, username)) >= limit:
            return refused
    except redis.RedisError as err:
        return _unavailable(err)

    session_id = str(uuid.uuid4())
    credential, token = credentials.issue(CREDENTIAL_CLASS_CHAT, CHAT_CREDENTIAL_NAME)
    record = {'sessionId': session_id, 'username': username, 'credentialId': str(credential.id)}
    try:
        admitted = client.register_script(_ADMIT)(
            keys=[person_key(username), record_key(session_id), attached_key(session_id),
                  credential_key(credential.id), events_key(session_id)],
            args=[limit, session_id, username, name, str(credential.id), timezone.now().isoformat(),
                  settings.LIBRARY_CHAT_IDLE_SECONDS])
        if not admitted:
            credentials.revoke(credential.id)
            return refused
        _send(client, COMMAND_START, session_id, repo=name, token=token,
              idleSeconds=str(settings.LIBRARY_CHAT_IDLE_SECONDS),
              liveSeconds=str(settings.LIBRARY_CHAT_LIVE_SECONDS))
        deadline = time.monotonic() + START_WAIT_SECONDS
        while True:
            if client.exists(live_key(session_id)):
                client.hset(record_key(session_id), 'answered', '1')
                return JsonResponse({'sessionId': session_id, 'repo': name}, status=201)
            if time.monotonic() >= deadline:
                break
            time.sleep(START_POLL_SECONDS)
    except redis.RedisError as err:
        credentials.revoke(credential.id)
        try:
            _delete(client, record)
        except redis.RedisError:
            pass
        return _unavailable(err)

    credentials.revoke(credential.id)
    try:
        _send(client, COMMAND_STOP, session_id)
        _delete(client, record)
    except redis.RedisError as err:
        logger.error('chat session %s: cannot clean up after a start no live key answered: %s', session_id, err)
    return JsonResponse({'error': f'the chat process did not start the session within {START_WAIT_SECONDS} '
                                  'seconds; try again later'}, status=503)


@library_view(['DELETE'])
def session(request, caller, session_id):
    """Stop the session: its token is revoked at once, the chat process is
    told to stop it, and its record and event stream are deleted."""
    session_id = str(session_id)
    try:
        client = _client()
        record = _owned_live(client, caller.username, session_id)
        if record is None:
            return _not_found(session_id)
        credentials.revoke(record['credentialId'])
        _send(client, COMMAND_STOP, session_id)
        _delete(client, record)
    except redis.RedisError as err:
        return _unavailable(err)
    return JsonResponse({'sessionId': session_id, 'result': 'stopped'})


@library_view(['POST'])
def messages(request, caller, session_id):
    session_id = str(session_id)
    try:
        body = _json_object(request)
    except ValueError as err:
        return JsonResponse({'error': str(err)}, status=400)
    unknown = set(body) - MESSAGE_KEYS
    if unknown:
        return JsonResponse({'error': f'unknown keys: {sorted(unknown)}'}, status=400)
    text = body.get('text')
    if not isinstance(text, str) or not text.strip():
        return JsonResponse({'error': 'text (a non-empty string) is required'}, status=400)
    return _command(caller, session_id, COMMAND_MESSAGE, text=text)


@library_view(['POST'])
def interrupt(request, caller, session_id):
    return _command(caller, str(session_id), COMMAND_INTERRUPT)


def _command(caller, session_id: str, command: str, **fields) -> JsonResponse:
    try:
        client = _client()
        if _owned_live(client, caller.username, session_id) is None:
            return _not_found(session_id)
        _send(client, command, session_id, **fields)
    except redis.RedisError as err:
        return _unavailable(err)
    return JsonResponse({'sessionId': session_id, 'result': 'sent'}, status=202)


@library_view(['GET'])
def events(request, caller, session_id):
    """The session's events as server-sent events, each with its stream id
    as its ``id``, so a reconnect with ``Last-Event-ID`` resumes after it;
    without one, from the session's first event. Each event's ``data`` is
    the event stream entry's fields as a JSON object."""
    session_id = str(session_id)
    after = request.headers.get('Last-Event-ID', '').strip() or '0-0'
    if not STREAM_ID.match(after):
        return JsonResponse({'error': 'Last-Event-ID must be a stream id, <ms>-<seq>'}, status=400)
    try:
        if _owned_live(_client(), caller.username, session_id) is None:
            return _not_found(session_id)
    except redis.RedisError as err:
        return _unavailable(err)
    response = StreamingHttpResponse(_event_lines(session_id, after), content_type='text/event-stream')
    response['Cache-Control'] = 'no-cache'
    response['X-Accel-Buffering'] = 'no'
    return response


def _event_lines(session_id: str, after: str):
    """Relay the event stream after ``after`` until the session is gone.

    A comment line is written when the stream opens and then at intervals
    of a third of ``LIBRARY_CHAT_IDLE_SECONDS``, and the attached key is
    refreshed only after that write succeeds: the server resumes this
    generator only once the comment was written, so a closed connection is
    noticed on that write and no refresh follows it (REQ-06)."""
    client = _client()
    idle = settings.LIBRARY_CHAT_IDLE_SECONDS
    refresh_every = idle / 3
    block_ms = max(1, int(min(refresh_every, EVENTS_POLL_SECONDS) * 1000))
    stream = events_key(session_id)
    next_refresh = 0.0
    try:
        while True:
            now = time.monotonic()
            if now >= next_refresh:
                # The write comes first: a closed connection fails it, the
                # generator is closed at this yield, and no refresh follows.
                yield ': attached\n\n'
                # XX: an expired attached key means the session is ending;
                # it is not brought back.
                client.set(attached_key(session_id), '1', ex=idle, xx=True)
                next_refresh = time.monotonic() + refresh_every
            entries = client.xread({stream: after}, block=block_ms)
            for _key, items in entries or ():
                for entry_id, fields in items:
                    after = entry_id
                    yield f'id: {entry_id}\ndata: {json.dumps(fields)}\n\n'
            if not entries:
                record = client.hgetall(record_key(session_id))
                if not record or not client.exists(live_key(session_id)):
                    return
    except redis.RedisError as err:
        logger.error('chat session %s: events stream closed: cannot read Redis: %s', session_id, err)
