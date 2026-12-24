"""
Shared helpers for the v9.2 Chat Panel tests of Core's side
(``test_v92_chat_*.py``): a stub chat process, a server-sent-events reader
and the routes' calls. Holds no tests of its own.

**The stub chat process** stands in for the PM Agents container's chat
process (Chat Panel §4: "Core's tests cover REQ-02, REQ-05 and REQ-06's Core
side with a stub chat process"). It is a thread that reads Core's command
stream and writes what the chat process writes, as the contract says:

- it deletes each command entry once read (a start's carries the token);
- on a start, it ignores one written more than 30 seconds before, writes the session's live key
  with the start's ``liveSeconds`` expiry, and keeps the token;
- it refreshes each live key every third of its expiry, and checks each
  attached key as often, ending a session whose attached key is gone;
- a message is answered by a reply in two ``text`` events and a
  ``turn_end``, written with ``NOMKSTREAM``; the second half can be held
  until the test releases it, so a test sees a reply before it finishes;
- an interrupt ends the held turn with ``turn_end``; a stop ends the
  session, deleting its live key.

``kill()`` stops the thread and leaves the live keys to expire, as a stopped
container does; ``purge=True`` deletes every live key before reading any
command, as the chat process does when its container starts.
"""

from __future__ import annotations

import json
import queue
import threading
import time
from types import SimpleNamespace

import redis as redis_lib
from django.test import Client

from library import chat

START_MAX_AGE_SECONDS = 30
URL = '/api/chat/sessions'


class StubChatProcess:
    def __init__(self, redis_url: str, *, answer_starts: bool = True, start_delay: float = 0.0,
                 purge: bool = False, hold_replies: bool = False):
        self.client = redis_lib.Redis.from_url(redis_url, decode_responses=True)
        self.answer_starts = answer_starts
        self.start_delay = start_delay
        self.purge = purge
        self.hold_replies = hold_replies
        self.sessions: dict[str, SimpleNamespace] = {}
        self.ended: dict[str, str] = {}
        self.commands: list[dict] = []
        self.release = threading.Event()
        self._stop = threading.Event()
        self._lock = threading.Lock()
        self._thread = threading.Thread(target=self._run, daemon=True)

    # ------------------------------------------------------------ control

    def start(self) -> 'StubChatProcess':
        if self.purge:
            for key in self.client.scan_iter('vertair:chat:live:*'):
                self.client.delete(key)
        self._thread.start()
        return self

    def kill(self) -> None:
        """The container stops: nothing is refreshed or deleted again."""
        self._stop.set()
        self._thread.join(timeout=5)

    def crash(self, session_id: str) -> None:
        """The tool crashes mid-turn: an error event, then the session ends."""
        with self._lock:
            self._event(session_id, type='error', message='the tool exited unexpectedly')
            self._end(session_id, 'crashed')

    def token(self, session_id: str) -> str:
        return self.sessions[session_id].token

    def wait_for(self, predicate, timeout: float = 10.0) -> bool:
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            if predicate():
                return True
            time.sleep(0.05)
        return predicate()

    # ------------------------------------------------------------ the loop

    def _run(self) -> None:
        after = '0-0'
        while not self._stop.is_set():
            entries = self.client.xread({chat.COMMAND_STREAM: after}, block=100)
            for _key, items in entries or ():
                for entry_id, fields in items:
                    after = entry_id
                    with self._lock:
                        self._command(entry_id, fields)
            with self._lock:
                self._tick()

    def _command(self, entry_id: str, fields: dict) -> None:
        self.commands.append(dict(fields))
        kind, session_id = fields.get('type'), fields.get('sessionId')
        self.client.xdel(chat.COMMAND_STREAM, entry_id)
        if kind == chat.COMMAND_START:
            written_ms = int(entry_id.split('-')[0])
            if time.time() * 1000 - written_ms > START_MAX_AGE_SECONDS * 1000 or not self.answer_starts:
                return
            if self.start_delay:
                time.sleep(self.start_delay)
            live = int(fields['liveSeconds'])
            self.client.set(chat.live_key(session_id), '1', ex=live)
            self.sessions[session_id] = SimpleNamespace(
                token=fields['token'], repo=fields['repo'], live=live, idle=int(fields['idleSeconds']),
                refreshed=time.monotonic(), checked=time.monotonic(), held=False)
        elif session_id in self.sessions:
            if kind == chat.COMMAND_MESSAGE:
                if self.hold_replies:
                    # Held before the first half is written, so a release the
                    # test sends on seeing it is never lost.
                    self.release.clear()
                    self.sessions[session_id].held = True
                self._event(session_id, type='text', text=f'You wrote: {fields["text"]}. ')
                if not self.hold_replies:
                    self._finish_reply(session_id)
            elif kind == chat.COMMAND_INTERRUPT:
                self.sessions[session_id].held = False
                self._event(session_id, type='turn_end', reason='interrupted')
            elif kind == chat.COMMAND_STOP:
                self._end(session_id, 'stopped')

    def _finish_reply(self, session_id: str) -> None:
        self._event(session_id, type='text', text='That is the whole reply.')
        self._event(session_id, type='turn_end')

    def _tick(self) -> None:
        now = time.monotonic()
        for session_id, session in list(self.sessions.items()):
            if session.held and self.release.is_set():
                session.held = False
                self._finish_reply(session_id)
            if now - session.refreshed >= session.live / 3:
                self.client.set(chat.live_key(session_id), '1', ex=session.live)
                session.refreshed = now
            if now - session.checked >= session.idle / 3:
                session.checked = now
                if not self.client.exists(chat.attached_key(session_id)):
                    self._end(session_id, 'idle')

    def _event(self, session_id: str, **fields) -> None:
        self.client.xadd(chat.events_key(session_id), fields, nomkstream=True)

    def _end(self, session_id: str, why: str) -> None:
        self.sessions.pop(session_id, None)
        self.client.delete(chat.live_key(session_id))
        self.ended[session_id] = why


# -------------------------------------------------------- server-sent events

class EventReader:
    """Reads a server-sent-events response on a thread, as a browser's
    ``EventSource`` does. ``close()`` drops the connection the way a closed
    tab does: the server notices on its next write, because the reader
    takes no chunk after that one and closes the response's generator at
    the ``yield`` that produced it, as a WSGI server does when a write
    fails."""

    def __init__(self, response):
        self.response = response
        self.events: 'queue.Queue[dict]' = queue.Queue()
        self.comments = 0
        self.close_called_at: float | None = None
        self.closed_at: float | None = None
        self.finished = threading.Event()
        self._closing = threading.Event()
        self._thread = threading.Thread(target=self._run, daemon=True)
        self._thread.start()

    def _run(self) -> None:
        try:
            for chunk in self.response.streaming_content:
                text = chunk.decode() if isinstance(chunk, bytes) else chunk
                self._parse(text)
                if self._closing.is_set():
                    break
        finally:
            self.response.close()
            self.closed_at = time.monotonic()
            self.finished.set()

    def _parse(self, text: str) -> None:
        for message in text.split('\n\n'):
            if not message:
                continue
            if message.startswith(':'):
                self.comments += 1
                continue
            event = {}
            for line in message.split('\n'):
                name, _, value = line.partition(': ')
                event[name] = value
            self.events.put({'id': event.get('id'), 'data': json.loads(event['data'])})

    def next(self, timeout: float = 10.0) -> dict:
        return self.events.get(timeout=timeout)

    def take(self, count: int, timeout: float = 10.0) -> list[dict]:
        return [self.next(timeout) for _ in range(count)]

    def wait_for_comment(self, timeout: float = 10.0) -> None:
        """Wait until the next comment line arrives."""
        seen = self.comments
        deadline = time.monotonic() + timeout
        while self.comments == seen:
            assert time.monotonic() < deadline, 'no comment line arrived'
            time.sleep(0.01)

    def close(self, timeout: float = 10.0) -> float:
        """Drop the connection, as a closed tab does; returns the time the
        close was asked for, once the server's generator has been closed."""
        self.close_called_at = time.monotonic()
        self._closing.set()
        assert self.finished.wait(timeout), 'the events stream did not notice the closed connection'
        return self.close_called_at


# ----------------------------------------------------------------- the routes

def start(client: Client, token: str, body: dict | None = None):
    return client.post(URL, data=json.dumps(body or {}), content_type='application/json',
                       headers={'X-CSRFToken': token})


def listed(client: Client) -> list[str]:
    response = client.get(URL)
    assert response.status_code == 200, response.content
    return [s['sessionId'] for s in response.json()['sessions']]


def send(client: Client, token: str, session_id: str, text: str):
    return client.post(f'{URL}/{session_id}/messages', data=json.dumps({'text': text}),
                       content_type='application/json', headers={'X-CSRFToken': token})


def interrupt(client: Client, token: str, session_id: str):
    return client.post(f'{URL}/{session_id}/interrupt', content_type='application/json',
                       headers={'X-CSRFToken': token})


def stop(client: Client, token: str, session_id: str):
    return client.delete(f'{URL}/{session_id}', headers={'X-CSRFToken': token})


def events(client: Client, session_id: str, last_event_id: str | None = None):
    headers = {'Last-Event-ID': last_event_id} if last_event_id else {}
    return client.get(f'{URL}/{session_id}/events', headers=headers)
