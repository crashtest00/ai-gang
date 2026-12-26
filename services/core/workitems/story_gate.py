"""
The story gate (Story Gate REQ-01, REQ-02, REQ-05, REQ-09 to REQ-11, Core's
part): a story reaches `in-review` by itself only when a check of it on Beta
passes.

Core decides that a check is due and moves the story on a pass, each in one
transaction with the fact that causes it. ScrumMaster creates the check, from
the event `work_item.story_check_due`.

- A **gated story** has type `story`, is not assigned to the Quality Engineer
  (a check is itself a story, and has no check), and is in a project where
  Core records status. `write_gate.route` answers the last part.
- An **open story** is a gated story that is not at `in-review` or settled.
- A story's **delivery** is the event that finished its work: the newest move
  of a child to `done`, or, with no children, the newest deployment record
  that names the story.
- A check's id is derived from the story and the delivery, and it is also the
  id of the event's outbox row. That row is the record that the check was
  started: a second one cannot exist, and nothing deletes it.

The store calls `evaluate` from the rollup and `after_done` from a transition;
`beta_deployment` calls `after_deployment`. Each locks the story row, so two
children that finish together give one event.
"""

from __future__ import annotations

import re
import uuid
from dataclasses import dataclass
from datetime import datetime
from typing import Any, Optional

from django.db import transaction

from . import project_config, registry, status_vocabulary, write_gate
from .models import (
    A2AMessage, BetaDeploymentRecord, OutboxEvent, ThreadValue, WorkItem, WorkItemArtifact, WorkItemHistory,
    WorkItemStoryDetail,
)

QUALITY_ENGINEER = 'quality-engineer-agent'
CHECK_DUE_EVENT = 'work_item.story_check_due'
MOVE_ACTOR = 'system:story-gate'
COMMENT_AUTHOR = 'system'

NOT_OPEN = 'not open, so it needs no check'
UNFINISHED = 'not due: not every child is done'
NOT_DEPLOYED = 'not due: no Beta deployment names it'
REJECTED = 'not due: nothing was delivered since it left in-review'
STARTED = 'its check was started before'
# The event was written, but ScrumMaster has not created the check from it. It
# does that within seconds, so this lasting means the event was lost.
NO_CHECK = ('its check was due, but no check exists. If this lasts longer than a few minutes, replay the event with '
            'services/scrummaster/scripts/redis-streams-replay.js')
DUE = 'check started'


@dataclass(frozen=True)
class Delivery:
    id: uuid.UUID
    at: datetime


def is_gated(item: WorkItem) -> bool:
    return (item.type == 'story' and item.assignee_agent_id != QUALITY_ENGINEER
            and write_gate.route(item.project, write_gate.Origins.ROLLUP) == write_gate.RECORD)


def is_open(item: WorkItem) -> bool:
    baseline = status_vocabulary.baseline_of(item.status, project_config.get_custom_statuses(item.project))
    return baseline not in ('in-review', *status_vocabulary.TERMINAL_STATUSES) and is_gated(item)


def deployments(project: str):
    """The project's Beta deployment records, newest first."""
    return BetaDeploymentRecord.objects.filter(
        project=registry.normalize_project_name(project)).order_by('-recorded_at', '-id')


def _naming(project: str, item_id):
    return deployments(project).filter(work_item_ids__contains=[str(item_id)])


def _newest_move(item_ids, custom_statuses, matches) -> Optional[WorkItemHistory]:
    """The newest status change of these items whose old and new baselines
    satisfy `matches`. Baselines are resolved here, as in the rollup, because
    the history holds the custom statuses' own names."""
    rows = WorkItemHistory.objects.filter(work_item_id__in=item_ids, field='status').order_by('-occurred_at', '-id')
    for row in rows:
        if matches(status_vocabulary.baseline_of(row.old_value, custom_statuses),
                   status_vocabulary.baseline_of(row.new_value, custom_statuses)):
            return row
    return None


def newest_delivery(story: WorkItem) -> Optional[Delivery]:
    """The story's delivery as §2.1 defines it, with none of REQ-02's
    conditions: an unfinished child or a story that left `in-review` does not
    change which event it is. The acceptance read uses it (Story Acceptance
    REQ-07)."""
    children = list(WorkItem.objects.filter(parent_id=story.id).values_list('id', flat=True))
    if children:
        finished = _newest_move(children, project_config.get_custom_statuses(story.project),
                                lambda old, new: new == 'done' and old != 'done')
        return Delivery(finished.id, finished.occurred_at) if finished else None
    record = _naming(story.project, story.id).first()
    return Delivery(record.id, record.recorded_at) if record else None


def _delivery(story: WorkItem) -> tuple[Optional[Delivery], str]:
    """The story's delivery when REQ-02's conditions 1 and 4 hold, else None
    and the reason."""
    custom_statuses = project_config.get_custom_statuses(story.project)
    children = list(WorkItem.objects.filter(parent_id=story.id).values_list('status', flat=True))
    if any(status_vocabulary.baseline_of(status, custom_statuses) != 'done' for status in children):
        return None, UNFINISHED
    delivery = newest_delivery(story)
    if delivery is None:
        return None, UNFINISHED if children else NOT_DEPLOYED

    left_review = _newest_move([story.id], custom_statuses,
                               lambda old, new: old == 'in-review' and new != 'in-review')
    if left_review is not None and left_review.occurred_at >= delivery.at:
        return None, REJECTED
    return delivery, ''


def _check_id(story: WorkItem, delivery: Delivery) -> uuid.UUID:
    return uuid.uuid5(story.id, str(delivery.id))


def _undeployed_children(story: WorkItem) -> list[WorkItem]:
    """The story's children that record a pull request and that no deployment
    names (REQ-02, condition 2). The caller knows that every child is done."""
    with_pull_request = WorkItemArtifact.objects.filter(
        artifact_type='pull_request', work_item__parent_id=story.id).values('work_item_id')
    children = WorkItem.objects.filter(id__in=with_pull_request).order_by('created_at', 'id')
    return [child for child in children if not _naming(story.project, child.id).exists()]


def _obstacle(story: WorkItem) -> Optional[tuple[str, str, str]]:
    """The first reason why a check that is otherwise due cannot start
    (REQ-09): its key, its text for the command, and its comment."""
    if not deployments(story.project).exists():
        return ('no-deployment', 'not due: the project has no Beta deployment',
                'The work of this story is done, but its story check cannot start, because this project has no '
                'recorded Beta deployment. The first deployment starts the check.')
    undeployed = _undeployed_children(story)
    if undeployed:
        names = [f'{child.display_name} ({child.id})' for child in undeployed]
        return ('undeployed', f'not due: no Beta deployment contains {", ".join(names)}',
                'The work of this story is done, but its story check cannot start, because no Beta deployment '
                'contains the pull request of:\n\n' + '\n'.join(f'- {name}' for name in names)
                + '\n\nThe deployment that contains it starts the check. You can also move the story by hand to '
                '`in-review`, then accept it in the acceptance view on its card. That overrides the check.')
    criteria = WorkItemStoryDetail.objects.filter(work_item_id=story.id).values_list(
        'acceptance_criteria', flat=True).first()
    if not re.search(r'\w', criteria or ''):
        return ('no-criteria', 'not started: it has no acceptance criteria',
                'The work of this story is done, but its story check cannot start, because the story has no '
                'acceptance criteria. Write them and run `manage.py evaluate_story_checks`. Or move the story by '
                'hand to `in-review`, then accept it in the acceptance view on its card. That overrides the check.')
    if QUALITY_ENGINEER not in registry.get_installed_project_agents(story.project):
        return ('no-verifier', 'not started: the project does not have the Quality Engineer enabled',
                'The work of this story is done, but its story check cannot start, because this project does not '
                'have the Quality Engineer enabled. Enable it and run `manage.py evaluate_story_checks`. Or move '
                'the story by hand to `in-review`, then accept it in the acceptance view on its card. That overrides '
                'the check.')
    return None


@transaction.atomic
def evaluate(story_id) -> str:
    """REQ-02: write the event for one story when its check is due, or
    REQ-09's comment when only an obstacle keeps it from starting. Returns the
    result in words. Repeating it writes nothing, also when the event exists
    and ScrumMaster has created no check from it."""
    from . import store

    story = WorkItem.objects.select_for_update().filter(id=story_id).first()
    if story is None or not is_open(story):
        return NOT_OPEN
    delivery, reason = _delivery(story)
    if delivery is None:
        return reason
    check_id = _check_id(story, delivery)
    if OutboxEvent.objects.filter(id=check_id).exists():
        # A check that the admin marked deleted still has its row, and a replay
        # could not create it again, so it counts as started.
        return STARTED if WorkItem.all_objects.filter(id=check_id).exists() else NO_CHECK
    obstacle = _obstacle(story)
    if obstacle:
        key, result, comment = obstacle
        store.append_comment(story.id, COMMENT_AUTHOR, comment, source_message_id=f'story-gate:{check_id}:{key}',
                             origin=write_gate.Origins.ROLLUP)
        return result
    store.write_outbox_event(
        event_id=check_id, project=story.project, event_type=CHECK_DUE_EVENT, work_item_id=story.id,
        payload={'workItemId': str(story.id), 'deliveryId': str(delivery.id), 'checkId': str(check_id)},
    )
    return f'{DUE}: {check_id}'


def open_stories(project: Optional[str] = None) -> list[WorkItem]:
    stories = WorkItem.objects.filter(type='story').order_by('project', 'created_at', 'id')
    if project is not None:
        stories = stories.filter(project__iexact=project)
    return [story for story in stories if is_open(story)]


def after_deployment(project: str, record: BetaDeploymentRecord) -> None:
    """REQ-02's second moment, in the transaction that created `record`: each
    story that it names, and the parent of each child that it names. The
    project's first deployment also starts the checks that waited for one
    (REQ-09), so then every open story is evaluated. The rows are locked in
    the order of their ids, so two deployments cannot deadlock."""
    named = WorkItem.objects.filter(id__in=record.work_item_ids)
    story_ids = {story_id for ids in named.values_list('id', 'parent_id') for story_id in ids if story_id}
    if not deployments(project).exclude(id=record.id).exists():
        story_ids.update(story.id for story in open_stories(project))
    for story_id in sorted(story_ids):
        evaluate(story_id)


def _verdict(check_id) -> Optional[ThreadValue]:
    """The check's recorded verdict, when it counts (Verdict Check and Rework
    REQ-01): one from before the check's newest move to `ready` does not."""
    check = WorkItem.objects.filter(id=check_id).first()
    if check is None:
        return None
    ready = _newest_move([check.id], project_config.get_custom_statuses(check.project),
                         lambda old, new: new == 'ready' and old != 'ready')
    if ready is None:
        return None
    return ThreadValue.objects.filter(
        thread_id=str(check.id), key='qe-verdict', updated_at__gt=ready.occurred_at).first()


def awaits_check(story: WorkItem) -> bool:
    """REQ-10: the story's work is delivered and its current check has not
    passed, whatever the reason."""
    from . import store

    if not is_open(story):
        return False
    delivery, _ = _delivery(story)
    if delivery is None:
        return False
    check = store.get_work_item(_check_id(story, delivery))
    if check is None or store.work_item_baseline(check) != 'done':
        return True
    verdict = _verdict(check.id)
    return verdict is None or verdict.value != 'pass'


def after_done(item: WorkItem) -> None:
    """REQ-05, in the transaction that moved `item` to `done`: when it is the
    current check of an open story and it passed, the story moves to
    `in-review`. Only a check has an outbox row with its own id. In every
    other case the verdict stays on the check and nothing moves."""
    from . import store

    event = OutboxEvent.objects.filter(id=item.id, event_type=CHECK_DUE_EVENT).first()
    if event is None:
        return
    story = WorkItem.objects.select_for_update().filter(id=event.work_item_id).first()
    if story is None or not is_open(story):
        return
    delivery, _ = _delivery(story)
    if delivery is None or _check_id(story, delivery) != item.id:
        return
    verdict = _verdict(item.id)
    if verdict is None or verdict.value != 'pass':
        return
    store._apply_status_change(story, 'in-review', MOVE_ACTOR, write_gate.Origins.ROLLUP)
    store.append_comment(story.id, COMMENT_AUTHOR, _pass_comment(item, verdict),
                         source_message_id=f'story-gate:{item.id}:pass', origin=write_gate.Origins.ROLLUP)


def _pass_comment(check: WorkItem, verdict: ThreadValue) -> str:
    revision = _checked_revision(check)
    record = deployments(check.project).filter(
        deployed_sha=revision, recorded_at__lte=verdict.updated_at).first() if revision else None
    lines = [
        f'The story check {check.id} passed. The story now waits for a person to accept it.', '',
        f'Verdict: {verdict.value}',
        f'Revision: {revision or "(not recorded)"}',
        f'Beta: {(record and record.beta_url) or "(no address recorded)"}',
    ]
    unsettled = _unsettled_criteria(check)
    if unsettled:
        lines += ['', 'The check could not settle these criteria. Judge them yourself:', '']
        lines += [f'- {verdict_word}: {criterion}' for criterion, verdict_word in unsettled]
    return '\n'.join(lines)


def _checked_revision(check: WorkItem) -> Optional[str]:
    """The revision that the check judged: the `Pin` of its newest dispatch,
    read from the archive. A deployment that arrived during the check is not
    what it judged, so the newest record would be wrong here."""
    dispatch = A2AMessage.objects.filter(task_id=str(check.id), direction=A2AMessage.DISPATCH).order_by(
        '-entry_ms', '-stream', '-entry_seq').first()
    parts = dispatch.parts if dispatch is not None and isinstance(dispatch.parts, list) else []
    for part in parts:
        text = part.get('text') if isinstance(part, dict) else None
        # The dispatch header is the first block of the prompt.
        pin = re.search(r'^Pin: (\S+)$', text.split('\n\n', 1)[0], re.MULTILINE) if isinstance(text, str) else None
        if pin:
            return pin.group(1)
    return None


def _unsettled_criteria(check: WorkItem) -> list[tuple[Any, str]]:
    """Each criterion that the recorded report gave as `ambiguous` or
    `unverifiable`. A report of another shape gives none: the check's own move
    to `done` must never fail here."""
    report = ThreadValue.objects.filter(thread_id=str(check.id), key='qe-report').values_list(
        'value', flat=True).first()
    return [(entry.get('criterion'), entry['verdict']) for entry in (report if isinstance(report, list) else [])
            if isinstance(entry, dict) and entry.get('verdict') in ('ambiguous', 'unverifiable')]
