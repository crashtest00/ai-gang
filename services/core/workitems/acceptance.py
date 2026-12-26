"""
Acceptance records (story-acceptance.md REQ-01, REQ-02 and the person rule of
REQ-05): the one write and the one read that other features use, and the rule
for who may accept.

``record_acceptance`` stores what a person decided and changes no status. The
caller decides what follows: a story's write moves the story, and a release's
approval does what the release needs.
"""

from __future__ import annotations

import re
from typing import Any, Iterable, Mapping, Optional

from django.db import transaction

from library.auth import PERSON_PERMISSION

from .assignment import ASSIGNABLE_USERS_GROUP
from .materialize import _normalize_criterion
from .models import AcceptanceEntry, AcceptanceRecord, WorkItem, WorkItemHistory

_REQUIRED_ENTRY_KEYS = {'criterion', 'decision'}
_ENTRY_KEYS = _REQUIRED_ENTRY_KEYS | {'note', 'acceptedRisk'}


class AcceptanceEntriesInvalidError(Exception):
    """An entry is malformed whatever the criteria are: its keys, a type, its
    decision or its note."""


class CriteriaMismatchError(Exception):
    """The entries do not cover the criteria exactly, once each."""

    def __init__(self, missing: list[str], unknown: list[str], repeated: list[str]):
        self.missing = missing
        self.unknown = unknown
        self.repeated = repeated
        parts = [(missing, 'no entry for'), (unknown, 'not a criterion of this work item'),
                 (repeated, 'more than one entry for')]
        super().__init__('the entries do not match the acceptance criteria: ' + '; '.join(
            f'{label}: ' + ', '.join(f'"{text}"' for text in texts) for texts, label in parts if texts))


def may_accept(user) -> bool:
    """REQ-05: whether this account is a person who may accept. A session
    alone does not prove a person, so the account needs the permission of
    every library write and membership of the group that may be assigned
    work."""
    return (user.is_active and user.has_perm(PERSON_PERMISSION)
            and user.groups.filter(name=ASSIGNABLE_USERS_GROUP).exists())


def split_criteria(field: Optional[str]) -> list[str]:
    """§2.1: the criteria of an acceptance criteria field, in order. Equal
    lines are one criterion."""
    lines = (_normalize_criterion(line) for line in re.split(r'\r?\n', field or ''))
    return list(dict.fromkeys(line for line in lines if line))


def newest_status_row(work_item_id) -> Optional[WorkItemHistory]:
    """The row that ``reviewId`` names: the item's last status change by time
    and then by id."""
    return (WorkItemHistory.objects.filter(work_item_id=work_item_id, field='status')
            .order_by('-occurred_at', '-id').first())


def validate_entries(entries: Any) -> list[dict]:
    """The entries with a blank ``acceptedRisk`` made null, or
    ``AcceptanceEntriesInvalidError``. A null ``note`` or ``acceptedRisk`` is
    the same as none."""
    if not isinstance(entries, list):
        raise AcceptanceEntriesInvalidError('entries must be a list')
    return [_validate_entry(entry, f'entry {number}') for number, entry in enumerate(entries, start=1)]


def _validate_entry(entry: Any, at: str) -> dict:
    if not isinstance(entry, dict):
        raise AcceptanceEntriesInvalidError(f'{at} is not an object')
    missing, extra = _REQUIRED_ENTRY_KEYS - set(entry), set(entry) - _ENTRY_KEYS
    if missing:
        raise AcceptanceEntriesInvalidError(f'{at} lacks {", ".join(sorted(missing))}')
    if extra:
        raise AcceptanceEntriesInvalidError(f'{at} has an unknown key: {", ".join(sorted(map(str, extra)))}')
    criterion, decision = entry['criterion'], entry['decision']
    note, risk = entry.get('note'), entry.get('acceptedRisk')
    if not isinstance(criterion, str):
        raise AcceptanceEntriesInvalidError(f'{at}: criterion must be text')
    for name, value in (('note', note), ('acceptedRisk', risk)):
        if value is not None and not isinstance(value, str):
            raise AcceptanceEntriesInvalidError(f'{at}: {name} must be text')
    if decision not in AcceptanceEntry.DECISIONS:
        raise AcceptanceEntriesInvalidError(
            f'{at}: decision must be one of {", ".join(AcceptanceEntry.DECISIONS)}')
    if decision == AcceptanceEntry.ACCEPTED:
        if note is not None:
            raise AcceptanceEntriesInvalidError(f'{at}: a note is not allowed with {decision}')
    elif note is None or not note.strip():
        raise AcceptanceEntriesInvalidError(f'{at}: {decision} needs a note')
    return {'criterion': criterion, 'decision': decision, 'note': note,
            'acceptedRisk': risk if risk is not None and risk.strip() else None}


def match_entries(criteria: Iterable[str], entries: list[dict]) -> list[dict]:
    """The validated entries in the order of the criteria, or
    ``CriteriaMismatchError``."""
    criteria = list(dict.fromkeys(criteria))
    given = [entry['criterion'] for entry in entries]
    missing = [text for text in criteria if text not in given]
    unknown = [text for text in dict.fromkeys(given) if text not in criteria]
    repeated = [text for text in dict.fromkeys(given) if text in criteria and given.count(text) > 1]
    if missing or unknown or repeated:
        raise CriteriaMismatchError(missing, unknown, repeated)
    by_criterion = {entry['criterion']: entry for entry in entries}
    return [by_criterion[text] for text in criteria]


@transaction.atomic
def record_acceptance(work_item: WorkItem, *, person: str, criteria: Iterable[str], entries: list[dict],
                      deployment_id=None, revision: Optional[str] = None, build_identifier: Optional[str] = None,
                      beta_url: Optional[str] = None, check_id=None, verdict: Optional[str] = None,
                      verdict_at=None, verifier_verdicts: Optional[Mapping[str, str]] = None) -> AcceptanceRecord:
    """REQ-02: writes one record and its entries inside the caller's
    transaction, and changes no status. ``person`` is the username of the
    session, ``entries`` are REQ-03's objects, and ``verifier_verdicts`` maps
    a criterion to the verifier's verdict for it.

    An empty ``criteria`` writes an accepting record with no entries, because
    a release can have none. Refusing that for a story is the caller's."""
    ordered = match_entries(criteria, validate_entries(entries))
    verdicts = verifier_verdicts or {}
    rejected = any(entry['decision'] == AcceptanceEntry.REJECTED for entry in ordered)
    record = AcceptanceRecord.objects.create(
        work_item=work_item,
        project=work_item.project,
        outcome=AcceptanceRecord.REJECTED if rejected else AcceptanceRecord.ACCEPTED,
        accepted_by=person,
        deployment_id=deployment_id,
        revision=revision,
        build_identifier=build_identifier,
        beta_url=beta_url,
        check_item_id=check_id,
        verdict=verdict,
        verdict_at=verdict_at,
        review=newest_status_row(work_item.id),
    )
    AcceptanceEntry.objects.bulk_create([
        AcceptanceEntry(
            record=record, position=position, criterion=entry['criterion'], decision=entry['decision'],
            note=entry['note'], accepted_risk=entry['acceptedRisk'],
            verifier_verdict=verdicts.get(entry['criterion']),
        )
        for position, entry in enumerate(ordered, start=1)
    ])
    return record


def newest_accepting(work_item_id) -> Optional[AcceptanceRecord]:
    """REQ-02: the item's newest accepting record with its ``entries``, or
    None. The one way another feature reads what was accepted and which risks
    were. A record alone does not make a story accepted: the story may have
    been reopened since, so read its status too."""
    return (AcceptanceRecord.objects.filter(work_item_id=work_item_id, outcome=AcceptanceRecord.ACCEPTED)
            .prefetch_related('entries').order_by('-recorded_at', '-id').first())
