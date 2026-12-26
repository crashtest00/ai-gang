"""
The internal dependency graph store, porting the order-independent
multi-pass materialization and no-progress handling to
operate against it. Direct port of the Node service's src/materialize.js,
itself a port of services/scrummaster/src/dependencies.js's materializeDecomposition
algorithm — same order-independent multi-pass loop, same no-progress
detection, same atomic all-or-nothing assignment validation — retargeted
at this service's own store (work_item/work_item_link) instead of Jira
issues. Used for a project in LOCAL mode.
"""

from __future__ import annotations

import logging
import re
import time
import uuid
from typing import Any, Optional

from django.db import transaction

from . import assignment, jira_writer, store, write_gate
from .models import WorkItem
from .story_gate import QUALITY_ENGINEER

logger = logging.getLogger(__name__)

# How long `_lock_blockers` waits before it tries the parent's row again.
_PARENT_LOCK_RETRY_S = 0.05


class MaterializationValidationError(Exception):
    code = 'MATERIALIZATION_VALIDATION_ERROR'

    def __init__(self, rejected, permitted_agents):
        super().__init__('Decomposition rejected — one or more subtasks reference an agent not permitted for this project')
        self.rejected = rejected
        self.permitted_agents = permitted_agents


class MaterializationNoProgressError(Exception):
    code = 'MATERIALIZATION_NO_PROGRESS'

    def __init__(self, unresolved):
        super().__init__('Decomposition materialization made no progress — unresolved blocker reference, self-dependency, or a cycle')
        self.unresolved = unresolved


class MaterializationUnknownBlockerError(MaterializationNoProgressError):
    """refinement-blockers-and-write-sets.md REQ-07 — a blocker that is in
    neither this service's store nor the batch. Its own `code` is not a
    permanent rejection: the command that creates the blocker may still be
    on its way, so the stream retries this one within its existing limit.
    `unresolved` names each refused subtask with only its unknown blockers."""
    code = 'MATERIALIZATION_UNKNOWN_BLOCKER'

    def __init__(self, unresolved):
        Exception.__init__(self, 'Decomposition not materialized — a subtask names a blocker that does not exist')
        self.unresolved = unresolved


class MaterializationForeignBlockerError(Exception):
    """REQ-07 — a blocker that exists but is not a child of the command's
    parent work item. Permanent: no retry changes a blocker's parent."""
    code = 'MATERIALIZATION_FOREIGN_BLOCKER'

    def __init__(self, unresolved):
        super().__init__('Decomposition rejected — a subtask names a blocker that is not a child of the same parent')
        self.unresolved = unresolved


class MaterializationExistingItemError(Exception):
    """refinement-blockers-and-write-sets.md REQ-08 — a subtask id that
    already belongs to a work item under another parent, or under none.
    Permanent, and that work item is left as it is."""
    code = 'MATERIALIZATION_EXISTING_ITEM'

    def __init__(self, subtask_id):
        super().__init__(
            f'Decomposition rejected — subtask id {subtask_id} already belongs to a work item that is not a '
            'child of this parent')
        self.subtask_id = subtask_id


class MaterializationUnresolvedArtifactError(Exception):
    """v4.1 agent-artifact-automation.md REQ-01 (build brief §1b
    carry-forward 6). store.create_work_item's own UnresolvedArtifactError
    (store.py's _assert_artifact_resolves) names only the artifact id;
    REQ-01's acceptance also needs the offending subtask id, which this
    wraps in at the one place — this per-proposal loop — that still knows
    which subtask was being materialized when the check failed. store.py is
    not edited. `code` matches store.UnresolvedArtifactError's own so
    command_consumer.py's existing PERMANENT_REJECTION_CODES entry for
    UNRESOLVED_ARTIFACT covers this too, with no change there."""
    code = 'UNRESOLVED_ARTIFACT'

    def __init__(self, subtask_id, artifact_error: str):
        super().__init__(f'materializeDecomposition: subtask {subtask_id} could not be created — {artifact_error}')
        self.subtask_id = subtask_id
        self.artifact_error = artifact_error


class MaterializationAcceptanceCriteriaError(Exception):
    """Assure 1 REQ-01 — a new subtask under a story whose description has
    no valid `## Acceptance Criteria` list. Permanent: the same request
    always fails the same way. `faults` names each subtask at fault, by
    display name and id, with its reason, and so does the error's text,
    which is what the rejection comment on the parent carries."""
    code = 'MATERIALIZATION_ACCEPTANCE_CRITERIA'

    def __init__(self, faults):
        lines = [f'- "{f["displayName"]}" ({f["id"]}): {f["reason"]}' for f in faults]
        super().__init__(
            f'Decomposition rejected — every new subtask needs a {ACCEPTANCE_CRITERIA_HEADING} list, '
            'one criterion per non-empty line, each line a "-", "*" or "<n>." list entry, no two the same:\n'
            + '\n'.join(lines))
        self.faults = faults




def plan_decomposition(subtasks: list[dict], *, resolved_ids=frozenset()) -> dict:
    """The order-independent multi-pass resolution of a decomposition's
    proposal graph, which **writes nothing**.

    Extracted from this module's own write loop
    (canonical-delivery-state.md REQ-11: "computed on the proposal graph
    (extracted from `materialize.py`'s write loop ... into a function that
    writes nothing) before any Jira call"), because a Jira-mode
    decomposition has to know the graph is sound — every `Blocked By`
    naming a proposal in the same command, no self-dependency and no cycle
    — before it creates a single Jira Sub-task, and "creates nothing on a
    rejection" is not something a Jira create can be rolled back into.

    `resolved_ids` are proposals that already exist and therefore count as
    resolvable blockers without being created again: in local mode the ids
    this service's own store already holds, in Jira mode the proposals the
    decomposition record already holds a Jira key for.

    Returns `{'order': [...], 'pairs': [(blocker_id, dependent_id), ...],
    'rootIds': {...}}` — `order` is every proposal in an order in which
    each proposal's blockers come first, `pairs` the Blocks edges to create
    (deduplicated), `rootIds` the proposals with no blocker at all, which
    are the ones that enter `ready`/Shovel Ready.

    Raises `MaterializationNoProgressError` naming every proposal still
    unresolved, exactly as the write loop did when its pass made no
    progress.

    The multi-pass shape is kept as it was — reverse iteration within a
    pass, removing each resolved proposal — so the order this returns is
    the order the write loop already created in."""
    resolved: set = set(resolved_ids)
    order: list[dict] = []
    pairs: list[tuple] = []
    linked_pairs: set[str] = set()

    pending = list(subtasks)
    progressed = True

    # Order-independent multi-pass resolution: a subtask resolved earlier in
    # THIS pass counts as resolvable for a later one in the same pass.
    while pending and progressed:
        progressed = False

        for i in range(len(pending) - 1, -1, -1):
            proposal = pending[i]
            blocked_by = proposal.get('Blocked By') or []

            if not all(blocker_id in resolved for blocker_id in blocked_by):
                continue

            order.append(proposal)
            resolved.add(proposal['id'])

            for blocker_id in blocked_by:
                pair_key = f'{blocker_id}->{proposal["id"]}'
                if pair_key not in linked_pairs:
                    pairs.append((blocker_id, proposal['id']))
                    linked_pairs.add(pair_key)

            del pending[i]
            progressed = True

    if pending:
        raise MaterializationNoProgressError([
            {'id': p['id'], 'displayName': p.get('displayName'), 'blockedBy': p.get('Blocked By') or []}
            for p in pending
        ])

    return {
        'order': order,
        'pairs': pairs,
        'rootIds': {s['id'] for s in subtasks if not s.get('Blocked By')},
    }


def _assert_proposal_artifacts_resolve(proposal: dict) -> None:
    """The artifact resolution `create_work_item` runs for us in local mode
    (`store._assert_artifact_resolves`, reached from
    `_record_specification_link` and `_add_artifact_link`), run explicitly
    and with no write for the pushing path — REQ-11 requires it "before any
    Jira call". The error is wrapped in the same
    `MaterializationUnresolvedArtifactError` the recording path raises, so
    both modes reject an unresolved artifact identically: one permanent
    rejection, one comment, the parent's `needs-clarification` or Blocked
    flag."""
    try:
        spec_link = proposal.get('specificationLink')
        if spec_link:
            store._assert_artifact_resolves(spec_link['artifactId'])
        for artifact_id in (proposal.get('artifactLinks') or []):
            store._assert_artifact_resolves(artifact_id)
    except store.UnresolvedArtifactError as err:
        raise MaterializationUnresolvedArtifactError(proposal['id'], str(err)) from err


# PM Agents REQ-03: the agents a Refinement Agent decomposition may not name.
PM_AGENT_IDS = ('pm-drafting-agent', 'pm-adjudicating-agent')
REFINEMENT_AGENT_ID = 'refinement-agent'
REFINEMENT_MAY_NOT_ASSIGN_PM_AGENT = 'REFINEMENT_MAY_NOT_ASSIGN_PM_AGENT'
# Pull Request Verification REQ-10: nor any other agent whose manifest entry
# sets `assignableByRefinement` to false. The field is optional, so the
# Quality Engineer, which every project lists, is refused by its id as well.
REFINEMENT_MAY_NOT_ASSIGN_AGENT = 'REFINEMENT_MAY_NOT_ASSIGN_AGENT'


def _refinement_may_assign(agent_id) -> bool:
    if agent_id in PM_AGENT_IDS or agent_id == QUALITY_ENGINEER:
        return False
    entry = assignment.registry.get_agent(agent_id)
    return not entry or entry.get('assignableByRefinement') is not False


def _reject_pm_agents_from_refinement(project: str, subtasks: list, validation: dict,
                                      actor: Optional[str]) -> dict:
    """PM Agents REQ-03: a batch whose actor's agent id (the part before any
    `:`) is `refinement-agent` and any of whose subtasks names a PM Agent, or
    another agent it may not assign (Pull Request Verification REQ-10), is
    rejected whole, through the same error the assignment check raises. A
    batch from any other actor, or naming no such agent, is returned as it came.
    A subtask the assignment check already rejected keeps its own reason. A
    rejected batch's permitted agents leave out those it may not assign."""
    agent_id = (actor or REFINEMENT_AGENT_ID).split(':', 1)[0]
    if agent_id != REFINEMENT_AGENT_ID:
        return validation
    already = {r.get('subtaskId') for r in validation.get('rejected', [])}
    extra = [
        {'subtaskId': s.get('id'), 'displayName': s.get('displayName'), 'requestedAgent': s.get('agent'),
         'code': REFINEMENT_MAY_NOT_ASSIGN_PM_AGENT if s.get('agent') in PM_AGENT_IDS
         else REFINEMENT_MAY_NOT_ASSIGN_AGENT}
        for s in subtasks or [] if not _refinement_may_assign(s.get('agent')) and s.get('id') not in already
    ]
    if validation['ok'] and not extra:
        return validation
    rejected = [*validation.get('rejected', []), *extra]
    permitted = validation.get('permittedAgents')
    if permitted is None:
        found = assignment.registry.get_project(project)
        permitted = assignment.registry.get_installed_project_agents(project) if found else []
    return {'ok': False, 'errorCode': 'INVALID_AGENT_ASSIGNMENT', 'rejected': rejected,
            'permittedAgents': [a for a in permitted if _refinement_may_assign(a)]}


ACCEPTANCE_CRITERIA_HEADING = '## Acceptance Criteria'
_CRITERION_MARKER = re.compile(r'^(?:[-*]|[0-9]+\.)(?:\s+|$)')
_SECTION_END = re.compile(r'^#{1,2}(?:\s|$)')


def _normalize_criterion(line: str) -> str:
    """One criterion as qe-report's `normalize` reads it
    (setup/modules/quality-engineer/tools/qe-report, `LIST_MARKER`): trimmed,
    one list marker removed, and trimmed again."""
    return _CRITERION_MARKER.sub('', line.strip(), count=1).strip()


def _acceptance_criteria_fault(description) -> Optional[str]:
    """Why `description` does not hold REQ-01's list, or None when it does.
    The section runs from the heading to the next heading of level 1 or 2,
    or to the end; every non-empty line of it must be one list entry with
    text, and no two entries may be the same once normalized."""
    lines = re.split(r'\r?\n', '' if description is None else str(description))
    starts = [i for i, line in enumerate(lines) if line.strip() == ACCEPTANCE_CRITERIA_HEADING]
    if not starts:
        return f'the description has no {ACCEPTANCE_CRITERIA_HEADING} heading'
    if len(starts) > 1:
        return f'the description has the {ACCEPTANCE_CRITERIA_HEADING} heading {len(starts)} times'
    entries: list[str] = []
    for line in lines[starts[0] + 1:]:
        text = line.strip()
        if _SECTION_END.match(text):
            break
        if not text:
            continue
        if not _CRITERION_MARKER.match(text):
            return f'the line "{text}" in {ACCEPTANCE_CRITERIA_HEADING} is not a list entry'
        criterion = _normalize_criterion(text)
        if not criterion:
            return f'the line "{text}" in {ACCEPTANCE_CRITERIA_HEADING} is a list marker with no text'
        if criterion in entries:
            return f'the criterion "{criterion}" appears twice in {ACCEPTANCE_CRITERIA_HEADING}'
        entries.append(criterion)
    if not entries:
        return f'the {ACCEPTANCE_CRITERIA_HEADING} section has no list entry'
    return None


def _reject_new_subtasks_without_criteria(parent_work_item_id, subtasks: list, verdict: str) -> None:
    """Assure 1 REQ-01: every new subtask of a story carries the list.
    Read before anything is written, on both routes. A request with no
    parent, or whose parent Core does not know or is not a story, is exempt,
    and so is every proposal that already exists: in Core's store, or, on
    `push`, in the decomposition record with a Jira key, which is what
    `_record_decomposition` and `_push_decomposition` skip on a redelivery.
    Any fault refuses the whole request, naming every subtask at fault."""
    parent_key = _id_key(parent_work_item_id) if parent_work_item_id else None
    parent = store.get_work_item(parent_key) if parent_key else None
    if parent is None or parent.type != 'story':
        return

    keys = {_id_key(s.get('id')) for s in subtasks} - {None}
    # BF-042: a deleted item still holds its id, so its proposal is no new
    # subtask to check here; `materialize_decomposition` refuses it by name.
    existing = {str(item_id) for item_id in WorkItem.all_objects.filter(id__in=keys).values_list('id', flat=True)}
    keyed = jira_writer.keyed_proposal_ids(subtasks) if verdict == write_gate.PUSH else set()

    faults = []
    for proposal in subtasks:
        if proposal.get('id') in keyed or _id_key(proposal.get('id')) in existing:
            continue
        reason = _acceptance_criteria_fault(proposal.get('description'))
        if reason:
            faults.append({'id': proposal.get('id'), 'displayName': proposal.get('displayName'), 'reason': reason})
    if faults:
        raise MaterializationAcceptanceCriteriaError(faults)


def materialize_decomposition(message: dict, project: str, *, actor: str = 'refinement-agent',
                               origin: str = write_gate.Origins.DIRECT,
                               completion_key: Optional[str] = None) -> dict:
    """message: { parentWorkItemId, subtasks: [{ id, displayName,
    description, agent, "Blocked By": [] }, ...] } — same shape
    the decomposition contract already defines, with
    `parentJiraIssueKey` renamed to `parentWorkItemId` (a canonical id, not
    a Jira key).

    **One of REQ-09's five routing handlers.** It calls `write_gate.route`
    first, before it opens a transaction, and acts on the answer
    (canonical-delivery-state.md REQ-09, "The routing layer"):

      record  this module's own write loop, as in every version before
              v5.2 — the canonical subtasks, their Blocks links and the
              root subtasks' `ready`;
      push    every validation the recording path runs apart from the gate,
              computed on the proposal graph with nothing written, and then
              REQ-09's writer, which executes the decomposition against
              Jira: a Sub-task per proposal under the parent's issue, a
              Blocks link per edge, and the project's Shovel Ready status
              on the roots (REQ-11). Nothing is recorded here: each
              subtask reaches `core` through its own `jira:issue_created`
              webhook, which REQ-11's mirror materializes with the
              proposal id the writer's record holds;
      refuse  the Django admin, which reaches this handler through no
              caller today, refused for symmetry with the other four.

    `origin` is the caller's, per `write_gate.Origins`, and is what `route`
    answers on: `ADMIN_UI` is refused in a Jira-mode project, as it is for
    every other routed write. Every store call the recording path makes
    carries it on, so a local-mode decomposition records the origin its
    caller had rather than an assumed `DIRECT`.

    `completion_key` is the command envelope's `messageId`, which
    `command_consumer.handle_command` passes to every routed handler but
    `append_comment` (REQ-09, step 5). On `push` the root transitions skip
    any step the completion record already shows done; the creates and
    links are made idempotent by the decomposition record itself, which
    holds each proposal's Jira key and each Blocks pair."""
    parent_work_item_id = message and message.get('parentWorkItemId')
    subtasks = message and message.get('subtasks')

    if not isinstance(subtasks, list):
        raise ValueError('materializeDecomposition: message is missing a subtasks array')

    # REQ-09, step 1: `route` first, before any transaction or lock, and the
    # handler states no mode.
    verdict = write_gate.route(project, origin)
    if verdict == write_gate.REFUSE:
        write_gate.refuse(origin, 'materializing a decomposition')

    # Assignment integrity: reject the whole decomposition atomically on
    # any invalid owner — nothing is written for a rejected decomposition,
    # in either mode.
    validation = assignment.validate_decomposition(project, subtasks)
    validation = _reject_pm_agents_from_refinement(project, subtasks, validation, actor)
    if not validation['ok']:
        raise MaterializationValidationError(validation['rejected'], validation['permittedAgents'])

    _reject_new_subtasks_without_criteria(parent_work_item_id, subtasks, verdict)

    try:
        if verdict == write_gate.PUSH:
            return _push_decomposition(project, parent_work_item_id, subtasks,
                                        completion_key=completion_key)
        return _record_decomposition(project, parent_work_item_id, subtasks, actor=actor, origin=origin)
    except MaterializationUnresolvedArtifactError as err:
        # v4.1 REQ-01 / carry-forward 3 — written AFTER the recording
        # path's atomic block has fully rolled back, and before any Jira
        # call on the pushing path, on the same pattern
        # store.transition_status uses for a refused release-candidate cut:
        # a comment written inside the same atomic block as a subsequent
        # raise would roll back along with it. Only reported when there is
        # a parent to report it on — handleCreateSubtask (gateway.js)
        # always supplies one; materialize_decomposition's own unit tests
        # that omit parentWorkItemId never reach this path.
        #
        # From v5.2 the COMMENT is not written here. Every rejection
        # `core` makes leaves exactly one comment, in one format, appended
        # by `command_consumer`'s handler after the permanent rejection and
        # keyed `<messageId>:rejection` (canonical-delivery-state.md
        # REQ-09, "Rejections, in every mode"); this module's own
        # unresolved-artifact comment is restated there, with the same two
        # ids in it. What stays here is the parent's status write, which no
        # other path can make: in local mode it records
        # `needs-clarification`, and in Jira mode `write_gate.route` sends
        # the same call to the writer, which sets the Blocked flag — the
        # flag Jira shows for all three of those statuses (REQ-09), and the
        # one Jira write a rejected decomposition makes besides its comment.
        #
        # The write below is best-effort: this report exists to help a
        # human find the parent, it must never replace `err` itself, which
        # is what command_consumer.py's dead-letter reason and
        # is_permanent_rejection need intact (the latter via err.code) to
        # dead-letter the command once instead of retrying it forever, so a
        # failure just logs and moves on.
        #
        # transition_status's own story-detail gate
        # (`_assert_story_fields_present`) normally can't refuse this call:
        # reaching materialize_decomposition at all means the parent
        # already sits at 'ready', which that same gate already required
        # the story fields for. If dispatch eligibility ever changes so a
        # parent can decompose before 'ready', this transition could start
        # being refused too — the try/except below is what keeps that
        # refusal from masking `err` if that happens.
        if parent_work_item_id:
            try:
                store.transition_status(
                    parent_work_item_id, 'needs-clarification', actor=actor, origin=origin,
                )
            except Exception:  # noqa: BLE001 - best-effort report; `err` below is what must propagate
                logger.warning(
                    'materialize_decomposition: could not transition parent %s to needs-clarification for '
                    'subtask %s', parent_work_item_id, err.subtask_id, exc_info=True,
                )
        raise


def _push_decomposition(project: str, parent_work_item_id, subtasks: list[dict], *,
                         completion_key: Optional[str] = None) -> dict:
    """REQ-09's `push` for a decomposition (REQ-11, "The writer executes a
    Jira-mode decomposition"). Every validation the recording path runs
    apart from the gate, with no row locked and nothing written, and then
    the writer.

    The no-progress rule and the artifact resolution both run here rather
    than inside the writer, because they are `materialize.py`'s rules and
    REQ-11 requires them "before any Jira call", with "nothing created on
    a rejection"."""
    parent = store.get_work_item(parent_work_item_id) if parent_work_item_id else None
    if parent is None:
        raise store.ValidationError(
            'materializeDecomposition: a Jira-mode decomposition needs its parent work item, '
            f'and {parent_work_item_id} does not exist — the Jira Sub-tasks are created under '
            "the parent's own issue"
        )

    already_keyed = jira_writer.keyed_proposal_ids(subtasks)
    plan = plan_decomposition(subtasks, resolved_ids=already_keyed)
    for proposal in plan['order']:
        _assert_proposal_artifacts_resolve(proposal)

    return jira_writer.execute_decomposition(
        project, parent, plan, completion_key=completion_key,
    )


def _id_key(work_item_id) -> Optional[str]:
    """`work_item_id` in the one spelling a stored id has, or None when it
    is not a UUID and so names no work item."""
    try:
        return str(uuid.UUID(str(work_item_id)))
    except ValueError:
        return None


def _lock_blockers(blocker_ids, parent_work_item_id) -> dict:
    """The existing work items among `blocker_ids`, keyed by `_id_key` and
    locked in id order until the caller's transaction ends (REQ-06). A
    blocker that another connection is completing is therefore read either
    after that commit, as `done`, or before it, in which case the completion
    waits for this transaction and then finds the new link.

    The parent's row is locked with them, because creating a child needs it,
    but this never waits for it while holding a blocker. A completion locks
    its item, the parent and then its dependents, so the completion of a
    sibling that one of these blockers waits on would deadlock with a
    materializer that held the blocker and waited for the parent. When the
    parent is taken, the blockers are released and both are tried again."""
    ids = {_id_key(blocker_id) for blocker_id in blocker_ids} - {None}
    parent = WorkItem.objects.filter(id=_id_key(parent_work_item_id))
    while True:
        savepoint = transaction.savepoint()
        locked = {str(item.id): item for item in
                  WorkItem.objects.select_for_update().filter(id__in=ids).order_by('id')}
        if not locked or not parent.exists() or parent.select_for_update(skip_locked=True).first() is not None:
            transaction.savepoint_commit(savepoint)
            return locked
        transaction.savepoint_rollback(savepoint)
        time.sleep(_PARENT_LOCK_RETRY_S)


def _blockers_matching(proposals: list[dict], blocker_ids: set) -> list[dict]:
    """The proposals that name any of `blocker_ids`, each with only those
    blockers, in `MaterializationNoProgressError.unresolved`'s shape."""
    found = []
    for proposal in proposals:
        named = [b for b in proposal.get('Blocked By') or [] if b in blocker_ids]
        if named:
            found.append({'id': proposal['id'], 'displayName': proposal.get('displayName'), 'blockedBy': named})
    return found


def _record_decomposition(project: str, parent_work_item_id, subtasks: list[dict], *,
                           actor: str, origin: str = write_gate.Origins.DIRECT) -> dict:
    """REQ-09's `record` — local mode's write loop, in one transaction, so
    a rejected batch creates nothing. The pass order comes from
    `plan_decomposition` above.

    From refinement-blockers-and-write-sets.md:

    - REQ-06: a blocker may be an existing child of the same parent as well
      as an item of the batch. A subtask whose blockers are all `done`
      already moves to `ready` here, because no later completion will move
      it. Each subtask's declared write set is stored with it.
    - REQ-07: a blocker that cannot be linked refuses the batch. No subtask
      is created with fewer blockers than its command names.
    - REQ-08: a subtask id that already exists under the same parent is left
      as it is: no create, no link, no transition."""
    id_to_work_item_id: dict[str, str] = {}
    with transaction.atomic():
        # Already-materialized proposals (redelivery/retry recovery) — this
        # service's store IS the durable record, so "recovery" here is
        # simply "the id already exists".
        for proposal in subtasks:
            existing = store.get_work_item(proposal['id'])
            if existing is None:
                # BF-042: an id a deleted item holds is refused, with a
                # message that says so, before anything is written.
                store.refuse_identity_of_deleted_item(proposal['id'], what='materializeDecomposition')
                continue
            if _id_key(existing.parent_id) != _id_key(parent_work_item_id):
                raise MaterializationExistingItemError(proposal['id'])
            id_to_work_item_id[proposal['id']] = proposal['id']  # canonical id === proposal id.

        new = [s for s in subtasks if s['id'] not in id_to_work_item_id]
        new_ids = {s['id'] for s in new}
        outside = {b for s in new for b in s.get('Blocked By') or [] if b not in new_ids}
        locked = _lock_blockers(outside, parent_work_item_id)

        existing_blockers = {b: locked[_id_key(b)] for b in outside if _id_key(b) in locked}
        foreign = {b for b, item in existing_blockers.items()
                   if _id_key(item.parent_id) != _id_key(parent_work_item_id)}
        if foreign:
            raise MaterializationForeignBlockerError(_blockers_matching(new, foreign))

        # Every outside blocker counts as resolved here, the unknown ones
        # too, so what this raises on is a self-dependency or a cycle. That
        # is permanent, and it is reported ahead of an unknown blocker,
        # which a retry may still resolve.
        plan = plan_decomposition(new, resolved_ids=outside)

        unknown = outside - set(existing_blockers)
        if unknown:
            raise MaterializationUnknownBlockerError(_blockers_matching(new, unknown))

        blocked_ids = {dependent_id for _blocker_id, dependent_id in plan['pairs']}
        for proposal in plan['order']:
            if proposal['id'] not in id_to_work_item_id:
                try:
                    store.create_work_item({
                        'id': proposal['id'],
                        'project': project,
                        'type': proposal.get('type') or 'task',
                        'displayName': proposal.get('displayName'),
                        'description': proposal.get('description'),
                        'assigneeAgentId': proposal.get('agent'),
                        'parentId': parent_work_item_id or None,
                        # The minimum status vocabulary distinguishes
                        # 'waiting-on-dependency' from 'proposed'; a
                        # dependent subtask starts life already known to be
                        # gated. Root subtasks stay 'proposed' here and are
                        # transitioned to 'ready' explicitly below, as is a
                        # dependent whose blockers are all done already.
                        'status': 'waiting-on-dependency' if proposal['id'] in blocked_ids else 'proposed',
                        # v4.1 agent-artifact-automation.md REQ-01 —
                        # the same two optional references `create`
                        # already accepts (work-items.md REQ-01,
                        # REQ-02), forwarded unchanged from the
                        # create_subtask/materializeDecomposition
                        # subtask entry. `.get()` is None/omitted for
                        # a proposal that carries neither, which
                        # create_work_item already treats as "no
                        # link" — no behavior change for a
                        # decomposition that doesn't use them.
                        'specificationLink': proposal.get('specificationLink'),
                        'artifactLinks': proposal.get('artifactLinks'),
                        # REQ-06 — None, for a subtask that declares no
                        # write set, is stored as undeclared.
                        'writesFiles': proposal.get('writesFiles'),
                        'writesServices': proposal.get('writesServices'),
                    }, actor=actor, origin=origin)
                except store.UnresolvedArtifactError as err:
                    # carry-forward 6 — store.py's own exception
                    # names only the artifact id; this is the one
                    # place that still knows which subtask was being
                    # materialized, so the subtask id is added here
                    # instead of editing store.py.
                    raise MaterializationUnresolvedArtifactError(proposal['id'], str(err)) from err
                id_to_work_item_id[proposal['id']] = proposal['id']

        for blocker_id, dependent_id in plan['pairs']:
            store.create_link(blocker_id, dependent_id, 'blocks', actor=actor, origin=origin)

        # A subtask with an unfinished blocker stays 'waiting-on-dependency',
        # gated by the blockers check in store.py. A blocker created in this
        # batch is never done, and the others are read from the rows locked
        # above.
        done = {b for b, item in existing_blockers.items() if item.status == 'done'}
        waiting_ids = {dependent_id for blocker_id, dependent_id in plan['pairs'] if blocker_id not in done}
        for proposal_id in dict.fromkeys(p['id'] for p in plan['order']):
            if proposal_id not in waiting_ids:
                store.transition_status(proposal_id, 'ready', actor=actor, origin=origin)

    return {'idToWorkItemId': id_to_work_item_id}
