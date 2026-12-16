"""
Shared harness for the decision-record tests (decision-records.md). Not
collected by pytest (``python_files = test_*.py``).

Every write here goes through the real dispatch: ``send`` builds the envelope
``canonicalWorkItems.publishCommand`` builds and hands it to
``command_consumer.handle_command``, the function the project's command
consumer calls for each entry; ``publish_decision`` puts the same envelope on
the real command stream for the tests that need the consumer's own
ack/dead-letter handling.
"""

from __future__ import annotations

import copy
import uuid

import pytest
from django.db import connection

from workitems import store
from workitems.command_consumer import handle_command
from workitems.envelope import Kind, build_envelope
from workitems.models import DecisionRecord, OutboxEvent
from workitems.stream_topology import command_stream_name
from workitems.streams import publish

PROJECT = 'test-project'
DECISION_TABLES = ('decision_work_item', 'decision_option', 'decision_premise', 'decision_record',
                   'decision_access_log')


@pytest.fixture
def decision_db(clean_db):
    """``clean_db`` plus the decision tables, which conftest's list predates.
    TRUNCATE fires no row trigger, so the append-only triggers allow it."""
    with connection.cursor() as cursor:
        cursor.execute(f"TRUNCATE {', '.join(DECISION_TABLES)} CASCADE")
    yield


def new_work_item(project: str = PROJECT, display_name: str = 'Decision test item') -> str:
    item_id = str(uuid.uuid4())
    store.create_work_item({'id': item_id, 'project': project, 'type': 'task', 'displayName': display_name},
                           actor='tester', origin='direct')
    return item_id


def decision_payload(**overrides) -> dict:
    """The AC-02 decision: three options and `Need more info`, the menu's
    pick 1, option 2 chosen, no reason."""
    payload = {
        'command': 'recordDecision', 'actor': 'pm-agent',
        'id': str(uuid.uuid4()),
        'question': 'Which store holds the record?',
        'background': 'A decision must survive as data.',
        'premises': [
            {'statement': 'The record lives in Core', 'kind': 'constraint', 'binding': 'PRD 7.2'},
            {'statement': 'Options are rows', 'kind': 'choice'},
        ],
        'options': [
            {'number': 1, 'whatHappens': 'Rows in Core', 'example': 'decision_option', 'cost': 'One migration'},
            {'number': 2, 'whatHappens': 'A JSON blob', 'example': 'options column', 'cost': 'Options not addressable'},
            {'number': 3, 'whatHappens': 'A file per record', 'cost': 'A second store'},
            {'number': 4, 'whatHappens': 'Need more info'},
        ],
        'menuPick': 1, 'chosen': 2,
        'decidedBy': 'jack@example.com', 'decidedAt': '2026-12-10T15:30:00+00:00',
        'sources': ['strategy/v8.0/PRD.md section 7.2'],
        'workItemIds': [],
    }
    payload.update(overrides)
    return payload


def without(payload: dict, *keys: str) -> dict:
    out = copy.deepcopy(payload)
    for key in keys:
        out.pop(key, None)
    return out


def envelope_for(payload: dict, project: str = PROJECT) -> dict:
    return build_envelope(Kind.WORK_ITEM_COMMAND, project, payload=payload)


def send(payload: dict, project: str = PROJECT):
    """The real dispatch path, without the consumer's thread."""
    return handle_command(envelope_for(payload, project))


def publish_decision(redis_client, payload: dict, project: str = PROJECT) -> dict:
    envelope = envelope_for(payload, project)
    publish(redis_client, command_stream_name(project), envelope)
    return envelope


def stored_ids() -> set:
    return {str(i) for i in DecisionRecord.objects.values_list('id', flat=True)}


def decision_rows_total() -> int:
    from workitems.models import DecisionOption, DecisionPremise, DecisionWorkItem
    return (DecisionRecord.objects.count() + DecisionPremise.objects.count()
            + DecisionOption.objects.count() + DecisionWorkItem.objects.count())


def decision_outbox_rows():
    return list(OutboxEvent.objects.filter(event_type=store.DECISION_EVENT_RECORDED).order_by('created_at'))
