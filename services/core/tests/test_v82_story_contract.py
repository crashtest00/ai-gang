"""
Story Foundry REQ-02 — the story contract and its check against Core.

The contract is ``setup/commons/story-contract.md``: the five statements a
person copies as a Foundry task's description, and no more. One of them names
the fields a story needs before it can leave ``proposed``. These tests hold
that statement to Core's own story-field check, read through the paths that
enforce it: ``store.create_work_item`` and ``store.transition_status``, the
functions Core's command consumer and routes call. Core's refusal names every
missing field, so a story with no detail makes Core list the whole set.
"""

from __future__ import annotations

import re
import uuid
from pathlib import Path

import pytest

from workitems import store

PROJECT = 'test-project'
SOURCE_DIR = Path(__file__).resolve().parent.parent.parent.parent
CONTRACT = SOURCE_DIR / 'setup' / 'commons' / 'story-contract.md'
MISSING = re.compile(r"Story is missing required fields and cannot leave 'proposed' status: (.+)$")


def contract_statements() -> list[str]:
    return [line for line in CONTRACT.read_text(encoding='utf-8').splitlines() if line.strip()]


def contract_fields() -> list[str]:
    """The field names in the statement about leaving ``proposed``, in the
    order the statement gives them."""
    [statement] = [s for s in contract_statements() if 'cannot leave `proposed`' in s]
    named = re.findall(r'`([^`]+)`', statement)
    return [name for name in named if name != 'proposed']


def fields_core_names_missing(raised: store.ValidationError) -> list[str]:
    match = MISSING.search(str(raised))
    assert match, f'Core refused the story for another reason: {raised}'
    return [name.strip() for name in match.group(1).split(',')]


def test_the_contract_is_five_statements_and_no_more():
    statements = contract_statements()
    assert len(statements) == 5
    assert all(s.startswith('- ') for s in statements), statements
    assert any('literally `ready` is dispatched' in s for s in statements)
    assert any('at most one specification link' in s for s in statements)
    assert any("first artifact link is the build brief" in s for s in statements)
    assert any('never changes a status' in s for s in statements)


def test_the_contract_names_exactly_the_fields_core_refuses_a_story_without_on_its_transition(clean_db):
    fields = contract_fields()
    assert len(fields) == 5

    story = uuid.uuid4()
    store.create_work_item({'id': story, 'project': PROJECT, 'type': 'story',
                            'displayName': 'A story with no detail', 'status': 'proposed'}, actor='tester')
    with pytest.raises(store.ValidationError) as refused:
        store.transition_status(story, 'ready', actor='tester')
    assert fields_core_names_missing(refused.value) == fields

    # Each field alone, left blank, is the one Core names.
    for blank in fields:
        detail = {name: 'given' for name in fields}
        detail[blank] = '   '
        with pytest.raises(store.ValidationError) as refused:
            store.create_work_item({'id': uuid.uuid4(), 'project': PROJECT, 'type': 'story',
                                    'displayName': f'A story without {blank}', 'status': 'ready',
                                    'storyDetail': detail}, actor='tester')
        assert fields_core_names_missing(refused.value) == [blank]


def test_a_story_with_every_field_the_contract_names_leaves_proposed(clean_db):
    detail = {name: f'the {name}' for name in contract_fields()}
    item = store.create_work_item({'id': uuid.uuid4(), 'project': PROJECT, 'type': 'story',
                                   'displayName': 'A story with its five fields', 'status': 'ready',
                                   'storyDetail': detail}, actor='tester')
    assert item.status == 'ready'
