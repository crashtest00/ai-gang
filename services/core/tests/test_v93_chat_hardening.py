"""
v9.3 T10, Chat Panel REQ-06 as amended by the v9.3 build brief's Decision 3:
a pending chat record (``answered`` ``0``) older than ``START_WAIT_SECONDS``
is dead: the list and the count skip it and delete it with its attached key,
credential key and event stream. One within the start wait is still counted
and kept. Runs through Core's real routes against the test Redis, with a
stub chat process that never answers a start.
"""

from __future__ import annotations

import threading
from datetime import timedelta

from django.utils import timezone

from library import chat
from tests.chat_core_support import listed, start
from tests.test_library_app_support import committed_lib  # noqa: F401 - a fixture committed_env builds on
from tests.test_v92_chat_core import alice, committed_env as env, wait_until  # noqa: F401 - a fixture


def _begin_pending_start(env, client, token, redis_client):
    """Run a real start whose start command is never answered, and return its
    session id once its record exists."""
    env.stub(answer_starts=False)
    out = {}

    def run():
        from django.db import connection
        try:
            out['response'] = start(client, token)
        finally:
            connection.close()

    thread = threading.Thread(target=run)
    thread.start()
    assert wait_until(lambda: len(redis_client.smembers(chat.person_key('alice'))) == 1, 5)
    (session_id,) = redis_client.smembers(chat.person_key('alice'))
    return session_id, thread


def _age(redis_client, session_id, seconds):
    redis_client.hset(chat.record_key(session_id), 'startedAt',
                      (timezone.now() - timedelta(seconds=seconds)).isoformat())


def test_req06_a_pending_record_older_than_the_start_wait_is_skipped_and_deleted(env, redis_client):
    client, token = alice()
    session_id, thread = _begin_pending_start(env, client, token, redis_client)
    credential_id = redis_client.hget(chat.record_key(session_id), 'credentialId')
    assert redis_client.exists(chat.attached_key(session_id), chat.credential_key(credential_id))
    _age(redis_client, session_id, chat.START_WAIT_SECONDS + 1)

    assert listed(client) == []

    assert not redis_client.exists(chat.record_key(session_id))
    assert not redis_client.exists(chat.attached_key(session_id))
    assert not redis_client.exists(chat.events_key(session_id))
    assert not redis_client.exists(chat.credential_key(credential_id))
    assert redis_client.smembers(chat.person_key('alice')) == set()
    thread.join(10)


def test_req06_an_old_pending_record_no_longer_holds_one_of_the_two_slots(env, redis_client):
    client, token = alice()
    session_id, thread = _begin_pending_start(env, client, token, redis_client)
    _age(redis_client, session_id, chat.START_WAIT_SECONDS + 1)
    env.stub()  # a stub that answers starts

    first, second = start(client, token), start(client, token)

    assert (first.status_code, second.status_code) == (201, 201)
    assert session_id not in listed(client)
    thread.join(10)


def test_req06_a_pending_record_within_the_start_wait_is_counted_and_kept(env, redis_client):
    client, token = alice()
    session_id, thread = _begin_pending_start(env, client, token, redis_client)
    _age(redis_client, session_id, chat.START_WAIT_SECONDS - 10)

    assert listed(client) == []  # pending: not listed

    assert redis_client.exists(chat.record_key(session_id))  # but kept
    assert redis_client.smembers(chat.person_key('alice')) == {session_id}
    thread.join(10)


def test_req06_start_gap_a_start_still_waiting_loses_its_record_to_a_list_past_the_wait(env, redis_client):
    """The watch-list's gap case: ``_start`` measures its wait from after it
    sends the start command, a moment after ``startedAt``. A list call in that
    gap deletes the record of a start about to be answered, and ``_start``'s
    later write of ``answered`` leaves a hash holding that field alone. This
    test records the behavior; closing it needs a change in ``_start``, which
    is proposed in T10's report and not made."""
    client, token = alice()
    session_id, thread = _begin_pending_start(env, client, token, redis_client)
    _age(redis_client, session_id, chat.START_WAIT_SECONDS + 1)

    assert listed(client) == []
    assert not redis_client.exists(chat.record_key(session_id))
    redis_client.hset(chat.record_key(session_id), 'answered', '1')  # what _start's write does

    assert redis_client.hgetall(chat.record_key(session_id)) == {'answered': '1'}
    assert listed(client) == []  # the orphan hash lists nothing and is not reachable by any person
    thread.join(10)
