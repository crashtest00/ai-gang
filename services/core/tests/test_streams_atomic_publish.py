"""Ontology Profile REQ-07 / audit row 5 (I-108): ``workitems.streams.publish``
claims its dedupe key and appends the entry in one Redis script, so a failure
between the two cannot leave a key set with no entry (which would make the
relay mark a row published with nothing on the stream).

Everything runs against the real test Redis. The failure is a real one: the
stream's key holds a string, so the script's ``XADD`` raises ``WRONGTYPE``.
"""

from __future__ import annotations

import uuid

import pytest
import redis as redis_lib
from django.db import transaction

from workitems.envelope import Kind, build_envelope
from workitems.models import OutboxEvent
from workitems.relay import relay_once
from workitems.store import write_outbox_event
from workitems.stream_topology import event_stream_name
from workitems.streams import publish

IDEM = 'vertair:idem:publish:'


def _envelope():
    return build_envelope(Kind.WORK_ITEM_EVENT, 'atomic-project', payload={'n': 1})


def test_first_publish_writes_one_entry_and_sets_the_key_with_its_ttl(redis_client):
    stream = f'atomic:{uuid.uuid4()}'
    envelope = _envelope()

    result = publish(redis_client, stream, envelope, dedupe_key='k1', dedupe_ttl_seconds=600)

    entries = redis_client.xrange(stream, '-', '+')
    assert len(entries) == 1
    assert result == {'deduped': False, 'entryId': entries[0][0], 'messageId': envelope['messageId']}
    assert redis_client.get(f'{IDEM}k1') == envelope['messageId']
    assert 0 < redis_client.ttl(f'{IDEM}k1') <= 600


def test_second_publish_with_the_same_key_is_deduped_and_writes_nothing(redis_client):
    stream = f'atomic:{uuid.uuid4()}'
    first = publish(redis_client, stream, _envelope(), dedupe_key='k2')
    second_envelope = _envelope()

    second = publish(redis_client, stream, second_envelope, dedupe_key='k2')

    assert second == {'deduped': True, 'entryId': None, 'messageId': second_envelope['messageId']}
    assert redis_client.xlen(stream) == 1
    assert redis_client.xrange(stream, '-', '+')[0][0] == first['entryId']


def test_without_a_dedupe_key_publish_is_a_plain_append(redis_client):
    stream = f'atomic:{uuid.uuid4()}'
    publish(redis_client, stream, _envelope())
    publish(redis_client, stream, _envelope())
    assert redis_client.xlen(stream) == 2
    assert not list(redis_client.scan_iter(f'{IDEM}*'))


def test_a_failing_xadd_leaves_no_claim_and_a_retry_writes_the_entry(redis_client):
    stream = f'atomic:{uuid.uuid4()}'
    redis_client.set(stream, 'not-a-stream')  # XADD on this key raises WRONGTYPE
    envelope = _envelope()

    with pytest.raises(redis_lib.exceptions.ResponseError, match='WRONGTYPE'):
        publish(redis_client, stream, envelope, dedupe_key='k3')
    assert redis_client.exists(f'{IDEM}k3') == 0, 'the claim must not outlive a failed append'

    redis_client.delete(stream)  # the fault is cleared
    result = publish(redis_client, stream, envelope, dedupe_key='k3')

    assert result['deduped'] is False and result['entryId']
    assert redis_client.xlen(stream) == 1
    assert redis_client.get(f'{IDEM}k3') == envelope['messageId']


def test_relay_does_not_mark_a_row_published_when_the_append_fails(clean_db, redis_client):
    project = 'atomic-relay-project'
    with transaction.atomic():
        outbox_id = write_outbox_event(project=project, event_type='x', work_item_id=None, payload={})
    stream = event_stream_name(project)
    redis_client.set(stream, 'not-a-stream')

    with pytest.raises(redis_lib.exceptions.ResponseError, match='WRONGTYPE'):
        relay_once(redis_client)

    row = OutboxEvent.objects.get(id=outbox_id)
    assert row.published_at is None and row.stream_entry_id is None

    redis_client.delete(stream)  # the fault is cleared
    assert relay_once(redis_client) == 1

    row = OutboxEvent.objects.get(id=outbox_id)
    assert row.published_at is not None
    assert row.stream_entry_id, 'the row names a real entry, not a deduped no-op'
    entries = redis_client.xrange(stream, '-', '+')
    assert [entry_id for entry_id, _ in entries] == [row.stream_entry_id]
