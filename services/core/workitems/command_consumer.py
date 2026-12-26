"""
The Streams command channel: the
only way an agent or ScrumMaster automation writes to canonical state.
This service exposes no synchronous write endpoint to agents or other
system components; a create/assign/transition/attach-artifact/
append-history request arrives only as a durably queued Streams command,
following the same ack/retry/dead-letter delivery pattern the Streams
layer already establishes. Direct port of the Node service's
src/commandConsumer.js, built on this service's own streams.py
reimplementation (see that module's comment for why it is a
reimplementation rather than a cross-language require()).
"""

from __future__ import annotations

import logging
import os
from typing import Any

from . import activity, assignment, beta_deployment, late_push, parking, store, write_gate
from .materialize import (
    REFINEMENT_MAY_NOT_ASSIGN_AGENT, REFINEMENT_MAY_NOT_ASSIGN_PM_AGENT, MaterializationUnknownBlockerError,
    materialize_decomposition,
)
from .stream_topology import COMMAND_GROUP, command_stream_name
from .streams import create_consumer

logger = logging.getLogger(__name__)

PERMANENT_REJECTION_CODES = {
    'VALIDATION_ERROR', 'ASSIGNMENT_REJECTED', 'DEPENDENCY_GATE_REJECTED', 'WRITE_GATE_REJECTED',
    'MATERIALIZATION_VALIDATION_ERROR', 'MATERIALIZATION_NO_PROGRESS', 'RELEASE_GATE_REJECTED',
    # work-items.md REQ-04 — an artifact id that does not resolve is a
    # well-formed rejection (bad input), not a transient failure.
    'UNRESOLVED_ARTIFACT',
    # refinement-blockers-and-write-sets.md REQ-07, REQ-08. A blocker that
    # does not exist yet (MATERIALIZATION_UNKNOWN_BLOCKER) is deliberately
    # not here: it is retried, and `_on_exhausted` reports the last failure.
    'MATERIALIZATION_FOREIGN_BLOCKER', 'MATERIALIZATION_EXISTING_ITEM',
    # Assure 1 REQ-01 — a new subtask with no valid acceptance criteria list.
    'MATERIALIZATION_ACCEPTANCE_CRITERIA',
    # projection-integrity.md REQ-08 — the item moved on before this command
    # was applied; trying it again cannot bring the expected status back.
    'EXPECTED_STATUS_MISMATCH',
}


def is_permanent_rejection(err: Exception) -> bool:
    """A validation/gate/assignment rejection is a well-formed, expected
    outcome (bad input or a project in Jira mode), not a transient failure
    — dead-letter it immediately rather than burning retry attempts on
    something a retry can never fix."""
    return getattr(err, 'code', None) in PERMANENT_REJECTION_CODES


def handle_command(envelope: dict[str, Any]) -> Any:
    """envelope['payload'] shape: { command, actor, ...commandArgs }.
    `command` is one of: create, assign, transitionStatus, attachArtifact,
    appendComment, createLink, materializeDecomposition,
    recordSpecificationLink, addArtifactLink (work-items.md REQ-01/REQ-02 —
    the only write path for these two references; see that spec's REQ-03),
    from v5.2 recordBetaDeployment and recordPipelineFailure, the two
    commands the gateway relays Jenkins' own payloads to
    (canonical-delivery-state.md REQ-01), recordLateBranchPush, which it
    relays the same way (repository-hygiene.md REQ-04), recordActivity
    (quota-aware-dispatch.md REQ-07), which writes one row of the project's
    activity and is not routed, and from v6.0
    recordA2AVerdict
    (durable-a2a-message-record.md REQ-04), which is not routed either, and
    from v8.0 recordDecision (decision-records.md REQ-07), likewise unrouted,
    and park and unpark (verdict-check-and-rework.md REQ-08), whose comment
    and status are routed and whose marker is Core's alone.

    Origin is always DIRECT here — this consumer IS the "direct" internal-API
    write path the router routes; a Jira-originated write instead goes through
    webhook_consumer.py with origin JIRA_WEBHOOK. recordSpecificationLink and
    addArtifactLink are not routed (neither touches a
    status/assignment/dependency field, and Jira carries no field for
    either).

    **The envelope's `messageId` is threaded to every routed handler but
    `append_comment`** (REQ-09, step 5): it is the `completion_key` the
    writer records each pushed step against, so a redelivered command whose
    Jira write already succeeded makes no second write. `append_comment`
    takes no separate key — its existing `source_message_id` IS the key, so
    this passes the payload's `sourceMessageId` where it has one and the
    envelope's `messageId` where it does not."""
    payload = envelope['payload']
    command = payload.get('command')
    actor = payload.get('actor')
    message_id = envelope.get('messageId')

    if command == 'create':
        return store.create_work_item(payload['input'], actor=actor, origin=write_gate.Origins.DIRECT)
    if command == 'assign':
        # human-work-items.md REQ-04: `agentId` sets the Agent Assignee;
        # `assigneeUser` — a username, or null to clear — sets or clears the
        # User Assignee. A key left out leaves that assignee as it is, and
        # the command must carry at least one of the two.
        user = payload['assigneeUser'] if 'assigneeUser' in payload else store.UNCHANGED
        return store.assign_work_item(payload['workItemId'], payload.get('agentId'), user=user, actor=actor,
                                       origin=write_gate.Origins.DIRECT, completion_key=message_id)
    if command == 'transitionStatus':
        result = store.transition_status(payload['workItemId'], payload['status'], actor=actor,
                                          origin=write_gate.Origins.DIRECT, completion_key=message_id,
                                          expected_status=payload.get('expectedStatus'))
        # projection-integrity.md REQ-09: a command has no answer, so a
        # repeated status is reported here. A pushed one returns a dict,
        # which carries no flag and is not reported.
        if getattr(result, 'status_changed', None) is False:
            logger.info('[command] transitionStatus %s: %s is already at "%s" — no change',
                        message_id, result.id, result.status)
        return result
    if command == 'attachArtifact':
        return store.attach_artifact(payload['workItemId'], payload['artifactType'], payload['reference'], actor=actor)
    if command == 'appendComment':
        return store.append_comment(
            payload['workItemId'], payload['author'], payload['body'],
            reference_file=payload.get('referenceFile'), reference_function=payload.get('referenceFunction'),
            source_message_id=payload.get('sourceMessageId') or message_id,
            origin=write_gate.Origins.DIRECT,
        )
    if command == 'createLink':
        return store.create_link(payload['fromWorkItemId'], payload['toWorkItemId'], payload['linkType'],
                                  actor=actor, origin=write_gate.Origins.DIRECT, completion_key=message_id)
    if command == 'recordSpecificationLink':
        return store.record_specification_link(
            payload['workItemId'], payload['artifactId'], payload['requirementId'], actor=actor,
        )
    if command == 'addArtifactLink':
        return store.add_artifact_link(payload['workItemId'], payload['artifactId'], actor=actor)
    if command == 'materializeDecomposition':
        # Decomposition materialization, ported from the dependency graph's
        # contract — see materialize.py. payload['message'] is the same
        # { parentWorkItemId, subtasks } shape dependencies.js's function
        # already uses.
        # REQ-09, step 5: the envelope's `messageId` reaches every routed
        # handler but `append_comment`, and `materialize_decomposition` is
        # the fifth of them — on `push` its root transitions skip any step
        # the writer's completion record already shows done.
        return materialize_decomposition(payload['message'], envelope['project'],
                                          actor=actor or 'refinement-agent',
                                          completion_key=message_id)
    if command == 'recordBetaDeployment':
        # canonical-delivery-state.md REQ-01 — the gateway relays Jenkins'
        # `beta_deployed` payload here, carrying the gateway envelope's own
        # messageId as `sourceMessageId`, because `publishCommand` mints a
        # fresh `messageId` on each relay and REQ-01's and REQ-05's keys
        # must survive a re-relay.
        return beta_deployment.record_beta_deployment(
            payload, envelope['project'],
            source_message_id=payload.get('sourceMessageId') or message_id,
        )
    if command == 'recordPipelineFailure':
        return beta_deployment.record_pipeline_failure(
            payload, envelope['project'],
            source_message_id=payload.get('sourceMessageId') or message_id,
        )
    if command == 'recordLateBranchPush':
        # repository-hygiene.md REQ-04 — no source_message_id: every build
        # that finds the same commit sends a new message, so the comment's
        # key comes from what the message says. The project is in the key of
        # a report that no work item claims (delivery-monitoring.md REQ-08).
        return late_push.record_late_branch_push(payload, envelope['project'])
    if command == 'recordActivity':
        # quota-aware-dispatch.md REQ-07. Not routed: the work tracker has no
        # surface for a project's activity. A malformed one raises
        # ValidationError, dead-lettered at once with no rejection comment,
        # since it names no work item.
        return activity.record_activity_command(
            payload, envelope['project'],
            source_message_id=payload.get('sourceMessageId') or message_id,
        )
    if command == 'recordA2AVerdict':
        # durable-a2a-message-record.md REQ-04 — ScrumMaster's verdict on one
        # A2A submission, or an outcome update for it. Not routed, like
        # recordSpecificationLink and addArtifactLink: the work tracker has
        # no surface for it, and it touches no work item, comment or
        # artifact row. A malformed one raises ValidationError, dead-lettered
        # at once with no rejection comment, since it names no work item.
        return store.record_a2a_verdict(envelope)
    if command == 'recordDecision':
        # decision-records.md REQ-07 — the one write path of a decision
        # record. Not routed, like recordA2AVerdict: a decision record
        # exists only in Core, so no project mode decides whether it is
        # written, and the store function takes no origin. Its `project` is
        # the envelope's. A malformed or conflicting one raises
        # ValidationError, dead-lettered at once with no rejection comment,
        # since it names no work item to comment on.
        return store.record_decision(payload, envelope['project'], actor=actor)
    if command == 'park':
        # verdict-check-and-rework.md REQ-08. The cause key makes a repeated
        # command change nothing, so the `messageId` is not needed.
        return parking.park(payload, actor=actor)
    if command == 'unpark':
        return parking.unpark(payload, actor=actor, message_id=message_id)

    err = ValueError(f'unknown command "{command}"')
    err.permanent = True  # not retryable — a malformed/unsupported command will never succeed.
    raise err


# ---------------------------------------------------------------------------
# Rejections, in every mode (canonical-delivery-state.md REQ-09)
# ---------------------------------------------------------------------------

# human-work-items.md REQ-13 — the "Reason:" sentence a rejected assignment's
# comment carries, chosen by its code and naming the requested value.
_ASSIGNMENT_REASONS = {
    assignment.UNKNOWN_AGENT: '"{0}" is not an agent provided by any installed module',
    assignment.AGENT_NOT_AVAILABLE: '"{0}" is a registered agent but is not enabled for this project',
    assignment.UNKNOWN_PROJECT: 'this project has no available-agent configuration, so "{0}" cannot be assigned',
    assignment.UNKNOWN_USER: 'no user account is named "{0}"',
    assignment.USER_INACTIVE: 'user "{0}" is deactivated',
    # PM Agents REQ-03 — the Refinement Agent's batch naming a PM Agent.
    REFINEMENT_MAY_NOT_ASSIGN_PM_AGENT: 'the Refinement Agent may not assign a PM Agent ("{0}")',
    # Pull Request Verification REQ-10 — its batch naming the Quality Engineer, for one.
    REFINEMENT_MAY_NOT_ASSIGN_AGENT: 'the Refinement Agent may not assign "{0}"',
    assignment.USER_NOT_ASSIGNABLE: f'user "{{0}}" is not a member of the "{assignment.ASSIGNABLE_USERS_GROUP}" group',
}

_AGENT_RECOVERY = ('Recovery: retry with one of the permitted agents above; if none is configured, '
                   'add this project\'s agents to its project configuration first.')
# Names the group and lists no users: every agent can read this comment
# (REQ-13; the specification's Escalation 3).
_USER_RECOVERY = (f'Recovery: assign an active member of the "{assignment.ASSIGNABLE_USERS_GROUP}" group; '
                  'an administrator grants membership, or reactivates an account, in the admin.')


def _reason(code, requested) -> str:
    template = _ASSIGNMENT_REASONS.get(code)
    if template is None:
        return f'"{requested}" was refused ({code})'
    return template.format(requested)


def _decomposition_entry_reason(entry: dict) -> str:
    """One rejected subtask's reason. An entry with no code names the entry
    and its requested agent instead."""
    name = f'subtask {entry.get("subtaskId")} ("{entry.get("displayName")}")'
    if entry.get('code'):
        return f'{name}: {_reason(entry["code"], entry.get("requestedAgent"))}'
    return f'{name} requested agent "{entry.get("requestedAgent")}", which is not permitted for this project'


def _rejection_detail(err: Exception) -> list[str]:
    """The detail each rejection carries, as REQ-09 lists it: rejected
    subtasks and permitted agents; an assignment's permitted agents; the
    dependency gate's incomplete blockers; unresolved subtasks and their
    blockers. A rejected assignment or decomposition also carries a
    "Reason:" sentence and a "Recovery:" line, and a rejected user no
    permitted-agents line (human-work-items.md REQ-13)."""
    lines: list[str] = []
    recovery = None

    result = getattr(err, 'result', None)
    if not isinstance(result, dict):
        result = None

    rejected = getattr(err, 'rejected', None)
    if rejected:
        # `assignment.validate_decomposition`'s own entry shape.
        lines.append('Rejected subtasks: ' + ', '.join(
            f'{r.get("subtaskId")} ("{r.get("displayName")}", requested agent "{r.get("requestedAgent")}")'
            if isinstance(r, dict) else str(r)
            for r in rejected
        ))
        lines.append('Reason: ' + '; '.join(
            _decomposition_entry_reason(r) if isinstance(r, dict) else str(r) for r in rejected
        ) + '.')
        recovery = _AGENT_RECOVERY
    elif result is not None and result.get('code'):
        requested = result.get('requestedUser') if 'requestedUser' in result else result.get('requestedAgent')
        lines.append(f'Reason: {_reason(result["code"], requested)}.')
        recovery = _USER_RECOVERY if result['code'] in assignment.USER_CODES else _AGENT_RECOVERY

    permitted = getattr(err, 'permitted_agents', None)
    if permitted is None and result is not None:
        permitted = result.get('permittedAgents')
    if permitted is not None:
        lines.append('Permitted agents for this project: ' + (', '.join(permitted) or '(none configured)'))

    if recovery:
        lines.append(recovery)

    blockers = getattr(err, 'blockers', None)
    if blockers:
        lines.append('Blockers not yet done: ' + ', '.join(str(b) for b in blockers))

    unresolved = getattr(err, 'unresolved', None)
    if unresolved:
        lines.append('Unresolved subtasks: ' + ', '.join(
            f'{u.get("id")} (blocked by {", ".join(str(b) for b in (u.get("blockedBy") or [])) or "nothing"})'
            if isinstance(u, dict) else str(u)
            for u in unresolved
        ))

    subtask_id = getattr(err, 'subtask_id', None)
    if subtask_id is not None:
        lines.append(
            f'No subtask was created for {subtask_id}; fix the reference and retry the decomposition.'
        )

    return lines


def _rejection_work_item_id(payload: dict[str, Any]) -> Any:
    """The work item the rejection comment goes on — for a decomposition,
    the parent."""
    if payload.get('command') == 'materializeDecomposition':
        return (payload.get('message') or {}).get('parentWorkItemId')
    return payload.get('workItemId') or (payload.get('input') or {}).get('id')


def append_rejection_comment(envelope: dict[str, Any], err: Exception) -> None:
    """REQ-09, "Rejections, in every mode": a command `core` rejects for a
    validation leaves exactly ONE comment on its work item (for a
    decomposition, on the parent), in every mode, through the one comment
    path, keyed `<messageId>:rejection` so a redelivery adds none. It is
    written after the rejected write's transaction has rolled back — this
    runs in the consumer's handler, outside any of them.

    The release gate keeps today's comment, appended inside
    `transition_status` itself, and this adds no second one for it.
    A rejection whose work item (or parent) does not exist leaves no
    comment."""
    payload = envelope.get('payload') or {}
    if getattr(err, 'code', None) == 'RELEASE_GATE_REJECTED':
        return

    work_item_id = _rejection_work_item_id(payload)
    if not work_item_id:
        return
    if store.get_work_item(work_item_id) is None:
        return

    body = f'[system] {payload.get("command")} rejected: {err}'
    detail = _rejection_detail(err)
    if detail:
        body += '\n\n' + '\n'.join(detail)

    store.append_comment(
        work_item_id, 'system', body,
        source_message_id=f'{envelope.get("messageId")}:rejection' if envelope.get('messageId') else None,
        origin=write_gate.Origins.DIRECT,
    )


def _handler(envelope: dict[str, Any]) -> None:
    try:
        handle_command(envelope)
    except Exception as err:
        if is_permanent_rejection(err):
            err.permanent = True
            try:
                append_rejection_comment(envelope, err)
            except Exception as comment_err:  # noqa: BLE001 - see below
                # REQ-09: "If its post fails transiently, the handler raises
                # that failure as transient. The redelivered command is
                # rejected again and posts only the comment not yet recorded
                # complete, and is then dead-lettered." So the transient
                # failure replaces the permanent one here deliberately: a
                # dead letter written now would lose the comment for good.
                logger.error(
                    '[command] %s was rejected permanently (%r) but its rejection comment could not be '
                    'posted — raising the post failure so the command is redelivered',
                    envelope.get('messageId'), err,
                )
                raise comment_err from err
        raise


def _on_exhausted(envelope: dict[str, Any], err: Exception) -> None:
    """refinement-blockers-and-write-sets.md REQ-07 — a blocker that never
    appeared is reported on the parent when the command's last attempt
    fails, under the same key as every other rejection comment, so a
    redelivered last attempt adds no second one. Every other exhausted
    failure is dead-lettered without a comment, as before."""
    if isinstance(err, MaterializationUnknownBlockerError):
        append_rejection_comment(envelope, err)


def create_command_consumer(redis_factory, project: str, *, consumer_name: str | None = None):
    return create_consumer(
        redis_factory,
        stream=command_stream_name(project),
        group=COMMAND_GROUP,
        consumer_name=consumer_name or os.uname().nodename,
        handler=_handler,
        on_exhausted=_on_exhausted,
    )
