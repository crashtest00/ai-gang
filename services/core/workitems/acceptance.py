"""
Acceptance records (story-acceptance.md REQ-01, REQ-02 and the person rule of
REQ-05): the one write and the one read that other features use, and the rule
for who may accept. Below them are what the acceptance view shows of a story
(REQ-07), a person's write on a story (REQ-03, REQ-04) and the guard that
makes that write the only way to complete a delivered story (REQ-06).

``record_acceptance`` stores what a person decided and changes no status. The
caller decides what follows: ``accept_story`` moves the story, and a release's
approval does what the release needs.
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Any, Iterable, Mapping, Optional
from uuid import UUID

from django.db import transaction
from django.db.models import OuterRef, Q, Subquery

from library.auth import PERSON_PERMISSION

from . import project_config, status_vocabulary, story_gate, write_gate
from .assignment import ASSIGNABLE_USERS_GROUP
from .materialize import _normalize_criterion
from .models import (
    AcceptanceEntry, AcceptanceRecord, BetaDeploymentRecord, ThreadValue, WorkItem, WorkItemHistory,
    WorkItemStoryDetail,
)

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


class StoryNotFoundError(Exception):
    """No story has this id."""


class AcceptanceConflictError(Exception):
    """The story cannot be accepted as the person was shown it. ``code`` tells
    a program which check refused."""

    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code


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


# ---------------------------------------------------------------------------
# REQ-07: what the acceptance view shows
# ---------------------------------------------------------------------------

@dataclass(frozen=True)
class CriterionVerdict:
    """The verifier's verdict for one criterion. ``needs`` is what an
    ``unverifiable`` one needs, and ``readings`` are those of an ``ambiguous``
    one."""

    verdict: Optional[str] = None
    proof: Optional[str] = None
    needs: Optional[str] = None
    readings: Optional[list[str]] = None


@dataclass(frozen=True)
class CurrentCheck:
    """A story's current check with a verdict that counts. ``criteria`` maps a
    criterion's text to its verdict and is empty without a readable report."""

    id: UUID
    verdict: str
    verdict_at: datetime
    criteria: Mapping[str, CriterionVerdict]

    @property
    def verifier_verdicts(self) -> dict[str, str]:
        """As ``record_acceptance`` takes them."""
        return {criterion: found.verdict for criterion, found in self.criteria.items()}


def current_check(story: WorkItem) -> Optional[CurrentCheck]:
    """§2.1: the check of the story's newest delivery, when it is `done` and
    has a verdict that counts, else None.

    One statement reads the check, its newest move to `ready`, the verdict and
    the report, because recording a verdict does not take the story's lock:
    separate reads could join one run's verdict to another run's report. A
    value from before that move belongs to an earlier run and does not count
    (Verdict Check and Rework REQ-01)."""
    delivery = story_gate.newest_delivery(story)
    if delivery is None:
        return None
    check_id = story_gate._check_id(story, delivery)
    custom_statuses = project_config.get_custom_statuses(story.project)
    # The history holds the custom statuses' own names.
    ready = ['ready', *(row['status'] for row in custom_statuses if row['baseline_status'] == 'ready')]
    moves = (WorkItemHistory.objects.filter(work_item_id=OuterRef('id'), field='status', new_value__in=ready)
             .exclude(old_value__in=ready).order_by('-occurred_at', '-id'))
    verdict = ThreadValue.objects.filter(thread_id=str(check_id), key='qe-verdict')
    report = ThreadValue.objects.filter(thread_id=str(check_id), key='qe-report')
    row = WorkItem.objects.filter(id=check_id).values(
        'status',
        ready_at=Subquery(moves.values('occurred_at')[:1]),
        verdict=Subquery(verdict.values('value')[:1]), verdict_at=Subquery(verdict.values('updated_at')[:1]),
        report=Subquery(report.values('value')[:1]), report_at=Subquery(report.values('updated_at')[:1]),
    ).first()
    if row is None or status_vocabulary.baseline_of(row['status'], custom_statuses) != 'done':
        return None

    def counts(recorded_at: Optional[datetime]) -> bool:
        return row['ready_at'] is not None and recorded_at is not None and recorded_at > row['ready_at']

    if not counts(row['verdict_at']) or not isinstance(row['verdict'], str):
        return None
    return CurrentCheck(check_id, row['verdict'], row['verdict_at'],
                        _report_verdicts(row['report']) if counts(row['report_at']) else {})


def _report_verdicts(report: Any) -> dict[str, CriterionVerdict]:
    """The verdicts of a `qe-report` value by criterion. What has another form
    than the tool writes is left out: it is not an error (REQ-07)."""
    verdicts = {}
    for entry in report if isinstance(report, list) else []:
        if not isinstance(entry, dict):
            continue
        criterion, verdict = entry.get('criterion'), entry.get('verdict')
        if not _is_text(criterion) or not _is_text(verdict):
            continue
        proof = entry['proof'] if _is_text(entry.get('proof')) else None
        if verdict == 'ambiguous':
            readings = entry.get('readings')
            found = CriterionVerdict(verdict, readings=[
                reading for reading in readings if _is_text(reading)] if isinstance(readings, list) else None)
        elif verdict == 'unverifiable':
            # The tool stores what the verifier needs under `proof`.
            found = CriterionVerdict(verdict, needs=proof)
        else:
            found = CriterionVerdict(verdict, proof=proof)
        verdicts[_normalize_criterion(criterion)] = found
    return verdicts


def _is_text(value: Any) -> bool:
    return isinstance(value, str) and value.strip() != ''


def newest_deployment(story: WorkItem) -> Optional[BetaDeploymentRecord]:
    """The project's newest Beta deployment, whether or not it names the
    story: it is what Beta runs."""
    return story_gate.deployments(story.project).first()


def story_criteria(story: WorkItem) -> list[str]:
    """§2.1: the story's criteria, in order."""
    return split_criteria(WorkItemStoryDetail.objects.filter(work_item_id=story.id)
                          .values_list('acceptance_criteria', flat=True).first())


def refusal_reason(story: WorkItem, user, criteria: list[str]) -> Optional[str]:
    """Why this account cannot accept the story now, in one sentence, or None
    when it can. Only the first reason that holds is given."""
    if story.status != 'in-review':
        return f'The story is `{story.status}`, and only a story at `in-review` can be accepted.'
    if not may_accept(user):
        return f'Your account is not in the group `{ASSIGNABLE_USERS_GROUP}`, whose members may accept a story.'
    if not criteria:
        return 'The story has no acceptance criteria to accept.'
    if write_gate.route(story.project, write_gate.Origins.ADMIN_UI) != write_gate.RECORD:
        return "The project's statuses are kept in its external tracker, so change the story's status there."
    return None


def read_acceptance(story: WorkItem, user) -> dict:
    """REQ-07: the whole answer of the read."""
    criteria = story_criteria(story)
    reason = refusal_reason(story, user, criteria)
    review, deployment, check = newest_status_row(story.id), newest_deployment(story), current_check(story)
    records = (AcceptanceRecord.objects.filter(work_item_id=story.id)
               .prefetch_related('entries').order_by('-recorded_at', '-id'))
    return {
        'status': story.status,
        'canAccept': reason is None,
        'reason': reason,
        'reviewId': str(review.id) if review else None,
        'deployment': {
            'id': str(deployment.id), 'revision': deployment.deployed_sha, 'build': deployment.build_identifier,
            # The view takes text here, and shows what is not an address as it is.
            'betaUrl': deployment.beta_url or '',
        } if deployment else None,
        'check': {
            'id': str(check.id), 'verdict': check.verdict, 'verdictAt': timestamp(check.verdict_at),
        } if check else None,
        'criteria': [
            _serialize_criterion(position, criterion, check.criteria.get(criterion) if check else None)
            for position, criterion in enumerate(criteria, start=1)
        ],
        'records': [serialize_record(record) for record in records],
    }


def _serialize_criterion(position: int, criterion: str, found: Optional[CriterionVerdict]) -> dict:
    found = found or CriterionVerdict()
    return {'position': position, 'criterion': criterion, 'verdict': found.verdict, 'proof': found.proof,
            'needs': found.needs, 'readings': found.readings}


def serialize_record(record: AcceptanceRecord) -> dict:
    return {
        'id': str(record.id),
        'workItemId': str(record.work_item_id),
        'projectId': record.project,
        'outcome': record.outcome,
        'acceptedBy': record.accepted_by,
        'recordedAt': timestamp(record.recorded_at),
        'deploymentId': _text(record.deployment_id),
        'revision': record.revision,
        'buildIdentifier': record.build_identifier,
        'betaUrl': record.beta_url,
        'checkId': _text(record.check_item_id),
        'verdict': record.verdict,
        'verdictAt': timestamp(record.verdict_at) if record.verdict_at else None,
        'reviewId': str(record.review_id),
        'entries': [{
            'position': entry.position, 'criterion': entry.criterion, 'decision': entry.decision,
            'note': entry.note, 'acceptedRisk': entry.accepted_risk, 'verifierVerdict': entry.verifier_verdict,
        } for entry in record.entries.all()],
    }


def _text(value) -> Optional[str]:
    return None if value is None else str(value)


def timestamp(at: datetime) -> str:
    """Every digit of the stored time. The JSON encoder keeps milliseconds
    only, and two verdicts of one second must differ (REQ-07)."""
    return at.astimezone(timezone.utc).strftime('%Y-%m-%dT%H:%M:%S.%fZ')


# ---------------------------------------------------------------------------
# REQ-03, REQ-04: a person's write on a story
# ---------------------------------------------------------------------------

@transaction.atomic
def accept_story(story_id, *, person: str, review_id: Optional[str], check_id: Optional[str],
                 verdict_at: Optional[str], deployment_id: Optional[str], entries: list[dict]) -> AcceptanceRecord:
    """Records what ``person`` decided on a story and moves it: to `done`, or
    to `in-progress` when an entry is `rejected`. The four values are what the
    read gave, as text, and ``entries`` come from ``validate_entries``.

    The story's row is locked first, so of two writes sent at once the second
    sees the first one's status. The check is read once and is not locked:
    Story Gate locks a check before its story, so locking it here could
    deadlock. An exception leaves nothing written: ``StoryNotFoundError``,
    ``AcceptanceConflictError``, ``CriteriaMismatchError``, or the gate's or
    the transition's own refusal."""
    from . import store  # it imports story_gate, as this module does

    story = WorkItem.objects.select_for_update().filter(id=story_id, type='story').first()
    if story is None:
        raise StoryNotFoundError(f'no story {story_id}')
    review = newest_status_row(story.id)
    if story.status != 'in-review':
        raise AcceptanceConflictError(
            'NOT_IN_REVIEW', f'The story is `{story.status}`, and only a story at `in-review` can be accepted.')
    if review is None or review_id != str(review.id):
        raise AcceptanceConflictError(
            'REVIEW_CHANGED', 'The story left review and came back after it was shown. Read it again.')
    check = current_check(story)
    if (check_id, verdict_at) != ((str(check.id), timestamp(check.verdict_at)) if check else (None, None)):
        raise AcceptanceConflictError(
            'CHECK_CHANGED', "The story's check or its verdict changed after it was shown. Read it again.")
    deployment = _shown_deployment(story, deployment_id)
    criteria = story_criteria(story)
    if not criteria:
        raise AcceptanceConflictError(
            'NO_CRITERIA', 'The story has no acceptance criteria. Write them before you accept it.')
    match_entries(criteria, entries)
    if write_gate.route(story.project, write_gate.Origins.ADMIN_UI) != write_gate.RECORD:
        write_gate.refuse(write_gate.Origins.ADMIN_UI, 'accepting a story or sending it back')

    record = record_acceptance(
        story, person=person, criteria=criteria, entries=entries,
        **({'deployment_id': deployment.id, 'revision': deployment.deployed_sha,
            'build_identifier': deployment.build_identifier, 'beta_url': deployment.beta_url} if deployment else {}),
        **({'check_id': check.id, 'verdict': check.verdict, 'verdict_at': check.verdict_at,
            'verifier_verdicts': check.verifier_verdicts} if check else {}))
    # REQ-04: whatever reads the story after its move finds the reasons.
    for entry in record.entries.all():
        if entry.decision == AcceptanceEntry.REJECTED:
            store.append_comment(story.id, person, f'Rejected: {entry.criterion}\n\n{entry.note}',
                                 source_message_id=f'acceptance:{record.id}:{entry.position}',
                                 origin=write_gate.Origins.ADMIN_UI)
    store._transition_status_core(
        story.id, 'done' if record.outcome == AcceptanceRecord.ACCEPTED else 'in-progress',
        actor=person, origin=write_gate.Origins.ADMIN_UI, accepting=True)
    return record


# ---------------------------------------------------------------------------
# REQ-06: only the acceptance write completes a delivered story
# ---------------------------------------------------------------------------

def is_delivered(story: WorkItem) -> bool:
    """§2.1's delivered story: Core records the project's status itself, and
    the story has or had a status that stands for `in-review`, one of its
    subtasks has or had one that stands for `done`, or a Beta deployment names
    the story or a subtask.

    The history is read as well as the present status, so moving a story or a
    subtask away again changes nothing. Name and assignee do not count,
    because a command can choose both; `story_gate.is_gated`, which reads the
    assignee, is therefore not the question here. `_base_manager` and the join
    from the history find every subtask that has a row, whatever
    `WorkItem.objects` leaves out."""
    if story.type != 'story' or write_gate.route(story.project, write_gate.Origins.ROLLUP) != write_gate.RECORD:
        return False
    custom_statuses = project_config.get_custom_statuses(story.project)

    def has_or_had(items: dict, rows: dict, baseline: str) -> bool:
        # The history holds the custom statuses' own names.
        names = [baseline, *(row['status'] for row in custom_statuses if row['baseline_status'] == baseline)]
        return (WorkItem._base_manager.filter(**items, status__in=names).exists()
                or WorkItemHistory.objects.filter(**rows, field='status').filter(
                    Q(old_value__in=names) | Q(new_value__in=names)).exists())

    if (has_or_had({'id': story.id}, {'work_item_id': story.id}, 'in-review')
            or has_or_had({'parent_id': story.id}, {'work_item__parent_id': story.id}, 'done')):
        return True
    subtasks = WorkItem._base_manager.filter(parent_id=story.id).values_list('id', flat=True)
    return story_gate.deployments(story.project).filter(
        work_item_ids__has_any_keys=[str(item_id) for item_id in (story.id, *subtasks)]).exists()


def done_refusal(item: WorkItem) -> Optional[str]:
    """Why ``item`` may not reach a status that stands for `done` by any write
    but ``accept_story``, or None. A story that is already there may change to
    another such status. An earlier accepting record does not count: a story
    that was reopened is accepted again."""
    baseline = status_vocabulary.baseline_of(item.status, project_config.get_custom_statuses(item.project))
    if baseline == 'done' or not is_delivered(item):
        return None
    return (f'delivered-story-not-accepted: the story {item.id} was delivered, so it is accepted from its '
            f'acceptance view in Vertair, not by a status change. A story that is not yet in-review is moved to '
            f'in-review first')


def _shown_deployment(story: WorkItem, deployment_id: Optional[str]) -> Optional[BetaDeploymentRecord]:
    """The deployment that the person was shown. It need not be the newest:
    Beta may be deployed again while the person reads."""
    of_project = story_gate.deployments(story.project)
    if deployment_id is None:
        if of_project.exists():
            raise AcceptanceConflictError(
                'DEPLOYMENT_CHANGED', 'The project was deployed to Beta after the story was shown. Read it again.')
        return None
    try:
        shown = of_project.filter(id=UUID(deployment_id)).first()
    except ValueError:
        shown = None
    if shown is None:
        raise AcceptanceConflictError(
            'UNKNOWN_DEPLOYMENT', "The deployment is not one of the project's Beta deployments. Read the story again.")
    return shown
