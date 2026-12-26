"""
The two commands the gateway relays Jenkins' own payloads to
(canonical-delivery-state.md REQ-01).

Jenkins publishes a `beta_deployed` payload on a successful post-merge dev
build and a `pipeline_retry` payload on a failed build, both onto the
project's gateway stream through the raw entry point of the commons publish
tool. `gateway.js`'s `dispatchGatewayOperation` relays each to `core` with
`publishCommand` as `recordBetaDeployment` and `recordPipelineFailure`, and
`command_consumer.handle_command` dispatches them here.

The `beta_deployed` payload also carries `merged_commits` (record-graph.md
REQ-05): a list of `{"sha": <full hash>, "pull_request": <url or null>}`, one
per promoted first-parent commit, which `record_beta_deployment` hands to
`store.pair_merged_commits`.

Neither payload names work by tracker key: Jenkins carries the promoted
**pull requests** (a promoted commit with no merged PR is carried as its
SHA), and `core` resolves each reference to the work item that recorded it
through REQ-02's resolver. A reference that resolves to nothing is logged at
error level as unresolved and dispatches nobody. `unclaimed` then surfaces it,
as a comment or in the project's activity (delivery-monitoring.md REQ-08).

The relay carries the GATEWAY envelope's `messageId` as `sourceMessageId`,
not the command envelope's own `messageId`, which `publishCommand` mints
afresh on each relay — so REQ-01's and REQ-05's keys survive a re-relay of
the same Jenkins message.
"""

from __future__ import annotations

import logging
from typing import Any, Optional

from django.db import IntegrityError, transaction
from django.utils import timezone

from . import envelope as envelope_module
from . import (
    jira_writer, project_config, redis_client, registry, status_vocabulary, store, story_gate, unclaimed, write_gate,
)
from .models import BetaDeploymentRecord, WebhookFailure, WorkItem
from .streams import publish

logger = logging.getLogger(__name__)

PIPELINE_FAILURE_AUTHOR = 'jenkins'

# REQ-05's evidence comment and REQ-01's failure comment share this literal
# author — both are canonical writes `core` makes on Jenkins' behalf, not
# Jenkins calling out itself.
BETA_EVIDENCE_AUTHOR = 'jenkins'

# REQ-09's step name for a status write, reused here rather than invented
# again: the webhook failure this module records for a no-legal-transition
# or `ValidationError` outcome is, like the writer's own, a failure of the
# "status" step.
STEP_STATUS = jira_writer.STEP_STATUS


def _references(payload: dict[str, Any]) -> list[str]:
    """The promoted pull requests, or a SHA for a promoted commit with no
    merged pull request (or whose lookup failed) — REQ-01's one list, under
    whichever of the two names the producer used."""
    raw = payload.get('pull_requests')
    if raw is None:
        raw = payload.get('references') or []
    if isinstance(raw, str):
        raw = [part for part in raw.split() if part]
    return [str(reference).strip() for reference in raw if str(reference).strip()]


def resolve_references(payload: dict[str, Any], *, message: str) -> tuple[list[str], list[str]]:
    """Each reference through REQ-02's resolver, de-duplicated across
    references (two promoted pull requests can belong to one work item), in
    the order the references arrived. The second list holds the references
    that no work item recorded."""
    work_item_ids: list[str] = []
    unclaimed_references: list[str] = []
    for reference in _references(payload):
        resolved = store.resolve_work_items_for_reference(reference, message=message)
        if not resolved:
            unclaimed_references.append(reference)
        for work_item_id in resolved:
            if work_item_id not in work_item_ids:
                work_item_ids.append(work_item_id)
    return work_item_ids, unclaimed_references


# ---------------------------------------------------------------------------
# recordBetaDeployment (REQ-01; its per-item evidence and transition are
# REQ-04/REQ-05's, built on the seam below)
# ---------------------------------------------------------------------------

def already_recorded(payload: dict[str, Any]) -> bool:
    """REQ-01 — `core` deduplicates a `beta_deployed` event on the deployed
    SHA and the build identifier, because the gateway deduplicates only by
    `messageId`: "a second message for the same SHA and build is
    acknowledged with no write"."""
    return BetaDeploymentRecord.objects.filter(
        deployed_sha=payload.get('deployed_sha') or '',
        build_identifier=payload.get('build_identifier') or '',
    ).exists()


def record_beta_deployment(payload: dict[str, Any], project: str, *,
                            source_message_id: Optional[str] = None) -> dict[str, Any]:
    """Resolve the promoted pull requests, apply the deployment to each
    work item it resolves, and record the deployment — in that order, the
    record written only once the last step has completed, so a redelivery
    of the same message runs its own incomplete steps (REQ-09
    "Redelivery") while a second message for the same deployment writes
    nothing.

    `apply_beta_deployment_to_work_item` is the per-item step:
    REQ-05's evidence comment and then REQ-04's transition, in that order,
    each keyed `<sourceMessageId>:<workItemId>`."""
    if already_recorded(payload):
        logger.info(
            '[beta-deployment] %s / build %s is already recorded — acknowledged with no write',
            payload.get('deployed_sha'), payload.get('build_identifier'),
        )
        return {'deduped': True, 'workItemIds': []}

    message = f'beta_deployed {source_message_id or "(no source messageId)"}'
    work_item_ids, unclaimed_references = resolve_references(payload, message=message)

    for work_item_id in work_item_ids:
        apply_beta_deployment_to_work_item(
            work_item_id, payload, completion_key=f'{source_message_id}:{work_item_id}',
        )

    # record-graph.md REQ-05 — pair each merged pull request with the commit
    # its merge produced. Before the deployment record is written, like the
    # steps above: a redelivery that died here runs it again, and
    # `attach_artifact` makes the repeat a no-op. An event without
    # `merged_commits` pairs nothing and reports nothing.
    store.pair_merged_commits(payload.get('merged_commits'), message=message)

    # delivery-monitoring.md REQ-08. Also before the deployment record, so that
    # a redelivery finishes the references a crash left.
    unclaimed.surface(unclaimed_references, payload, project, event=unclaimed.DEPLOYMENT,
                      source_message_id=source_message_id)

    try:
        with transaction.atomic():
            record = BetaDeploymentRecord.objects.create(
                project=registry.normalize_project_name(project),
                deployed_sha=payload.get('deployed_sha') or '',
                build_identifier=payload.get('build_identifier') or '',
                build_url=payload.get('build_url'),
                beta_url=payload.get('beta_url'),
                source_message_id=source_message_id,
                work_item_ids=work_item_ids,
                recorded_at=timezone.now(),
            )
            # Story Gate REQ-02: the story checks that this deployment makes
            # due, in the same transaction as its record.
            story_gate.after_deployment(project, record)
    except IntegrityError:
        if not already_recorded(payload):
            raise
        # `uq_beta_deployment_sha_build` — another delivery of the same
        # deployment recorded it between the check above and here. The
        # record says the deployment is applied; which message applied it
        # does not matter.
        logger.info('[beta-deployment] %s / build %s was recorded concurrently',
                    payload.get('deployed_sha'), payload.get('build_identifier'))
        return {'deduped': True, 'workItemIds': work_item_ids}

    return {'deduped': False, 'workItemIds': work_item_ids}


def evidence_comment_body(payload: dict[str, Any]) -> str:
    """REQ-05's beta-evidence comment: "the comment carries the Beta URL,
    deployed SHA, build identifier and build log" — the same content
    `Jenkinsfile.template:254-278` posted directly to Jira before this
    stage, now built here instead of by Jenkins."""
    lines = ['Deployed to beta.']
    beta_url = payload.get('beta_url')
    if beta_url:
        lines.append(f'Beta: {beta_url}')
    lines.append(f'Deployed SHA: {payload.get("deployed_sha") or "(unknown)"}')
    lines.append(f'Build: {payload.get("build_identifier") or "(unknown)"}')
    build_url = payload.get('build_url')
    if build_url:
        lines.append(f'Build log: {build_url}')
    return '\n'.join(lines)


def _delivered_status(item: WorkItem) -> Optional[str]:
    """The status a deployment report gives a delivered item
    (subtask-completion.md REQ-01): `done` for a subtask, which is an item
    whose direct parent is a story, and `in-review` for every other item.
    Only the direct parent's type counts. The child of a subtask waits at
    `in-review`, because completing it could let the rollup finish the
    subtask before the subtask's own pull request is delivered. None for a
    gated story that is no subtask: only its check on Beta, or a person,
    moves it to `in-review` (Story Gate REQ-01).

    A report never completes a story in a project where Core records status
    (story-acceptance.md REQ-06), whatever its parent and its assignee are:
    only the acceptance write does. Such a story whose parent is a story is
    given what a story with no parent is given: None when it is gated, and
    `in-review` when it is not, as one assigned to the Quality Engineer. The
    rule is decided here and not by the transition guard, because the items
    move before the deployment record is written, so the story does not yet
    count as delivered. A project with an external tracker keeps the move to
    `done`."""
    if story_gate.is_gated(item):
        return None
    parent = store.get_work_item(item.parent_id) if item.parent_id else None
    if parent is None or parent.type != 'story':
        return 'in-review'
    if item.type == 'story' and write_gate.route(item.project, write_gate.Origins.DIRECT) == write_gate.RECORD:
        return 'in-review'
    return 'done'


def _record_status_failure(item: WorkItem, reason: str, payload: dict[str, Any], *, completion_key: str) -> None:
    """One webhook failure of the `status` step for one report and one work
    item: a report repeated after Core stopped part-way adds no second one
    (subtask-completion.md REQ-06)."""
    if WebhookFailure.objects.filter(
            work_item_id=item.id, payload__step=STEP_STATUS, payload__completion_key=completion_key).exists():
        return
    jira_writer.record_webhook_failure(
        item, reason,
        {'step': STEP_STATUS, 'build_identifier': payload.get('build_identifier'),
         'completion_key': completion_key},
    )


def apply_beta_deployment_to_work_item(work_item_id, payload: dict[str, Any], *,
                                        completion_key: str) -> None:
    """REQ-05's evidence comment and REQ-04's transition for one resolved
    work item, to the status `_delivered_status` gives it, evidence first — the ordering `Jenkinsfile.template`
    guaranteed for free with one sequential shell loop and that two
    independently consumed events would lose. Both calls carry the same
    `completion_key` (`<sourceMessageId>:<workItemId>`): the comment path's
    own step (`comment`) and `transition_status`'s push step (`status`)
    never collide on it, and a redelivery that already completed one of the
    two steps skips only that one.

    The handler states no mode: `store.append_comment` and
    `store.transition_status` each ask `write_gate.route` and either record
    or push accordingly (REQ-09). In Jira mode the comment call pushes
    in-process before this returns, so the transition call that follows
    cannot reach Jira first (REQ-05, "The order holds because one handler
    makes both calls, comment first").

    REQ-04's no-legal-transition handling reads the work item's *canonical
    baseline status* (a custom status resolves to its baseline first,
    `status_vocabulary.baseline_of`), not the project's mode:

      already the target status  the write already took effect — do
                            nothing further, record no webhook failure. For
                            a subtask that is `done`, whoever moved it
                            there, so a subtask at `in-review` still moves;
      any other of `done`/`cancelled`/`failed`  no legal transition — the evidence
                            comment above still lands, `transition_status`
                            is not called, and exactly one webhook failure
                            is recorded naming this work item and the
                            `status` step;
      anything else         call `transition_status`; a `ValidationError`
                            from it is treated the same as a no-legal-
                            transition outcome (comment kept, one webhook
                            failure recorded, nothing raised to the
                            consumer).

    A Jira-mode push's OWN missing-transition outcome (the ticket offers no
    transition to the target status) is `jira_writer`'s to record, inside
    `transition_status`'s push branch — not duplicated here."""
    item = store.get_work_item(work_item_id)
    if item is None:
        # The association that resolved this id still pointed somewhere;
        # the work item itself is gone by the time delivery caught up. Not
        # one of REQ-04's named outcomes — logged, not recorded as a
        # webhook failure naming a work item that no longer exists.
        logger.error(
            '[beta-deployment] work item %s resolved for build %s no longer exists — '
            'no evidence comment, no transition',
            work_item_id, payload.get('build_identifier'),
        )
        return

    store.append_comment(
        work_item_id, BETA_EVIDENCE_AUTHOR, evidence_comment_body(payload),
        source_message_id=completion_key, origin=write_gate.Origins.DIRECT,
    )

    custom_statuses = project_config.get_custom_statuses(item.project)
    baseline = status_vocabulary.baseline_of(item.status, custom_statuses)

    target = _delivered_status(item)

    if target is None or baseline == target:
        return

    if baseline in status_vocabulary.TERMINAL_STATUSES:
        _record_status_failure(
            item,
            f'beta deployment: work item {work_item_id} has no legal transition to "{target}" '
            f'(status is "{item.status}")',
            payload, completion_key=completion_key,
        )
        return

    try:
        store.transition_status(
            work_item_id, target, actor=BETA_EVIDENCE_AUTHOR,
            origin=write_gate.Origins.DIRECT, completion_key=completion_key, deploying=True,
        )
    except (store.ValidationError, jira_writer.JiraWriteRejectedError) as err:
        # REQ-04: a Jira-mode project whose map writes no Jira status for
        # the target has its push rejected by the writer as a validation
        # (`JiraWriteRejectedError`, which is not a `store.ValidationError`),
        # and the handler records it the same way.
        _record_status_failure(
            item,
            f'beta deployment: transitionStatus raised a {type(err).__name__} for work item '
            f'{work_item_id}: {err}',
            payload, completion_key=completion_key,
        )


# ---------------------------------------------------------------------------
# recordPipelineFailure (REQ-01, "A failed build reports the same pull
# requests, and `core` resolves them")
# ---------------------------------------------------------------------------

# The failure's own evidence rides in the retry the agent is dispatched from, so
# it is bounded here as well as by the Jenkins handler that produced it.
FAILURE_LOG_MAX_CHARS = 4000


def bounded_failure_log(payload: dict[str, Any]) -> str:
    """The tail of the failed build's log, cut to its last
    FAILURE_LOG_MAX_CHARS characters; '' when the message carried none."""
    log = payload.get('failure_log')
    if not isinstance(log, str):
        return ''
    return log[-FAILURE_LOG_MAX_CHARS:]


def failure_comment_body(payload: dict[str, Any]) -> str:
    """The same comment Jenkins posted to each affected ticket before it
    published the retry (`Jenkinsfile.template`'s failure handler), which
    `canonical-work-model.md` REQ-12 forbids dropping. Jenkins still builds
    the text; `core` appends it."""
    text = payload.get('failure_text') or 'The project pipeline failed.'
    build_url = payload.get('build_url')
    body = text
    failed_stage = payload.get('failed_stage')
    if failed_stage:
        body += f'\n\nFailed stage: {failed_stage}'
    failure_log = bounded_failure_log(payload)
    if failure_log:
        body += f'\n\nEnd of the build log:\n{failure_log}'
    if build_url:
        body += f'\n\nBuild log: {build_url}'
    body += '\n\nPlease review and fix.'
    return body


def infrastructure_comment_body(payload: dict[str, Any]) -> str:
    """delivery-monitoring.md REQ-07 — the comment for a failure that the
    build marked as the infrastructure's. It carries no log and does not ask
    for a fix, because the project's code did not fail."""
    body = unclaimed.INFRASTRUCTURE_FAILURE_TEXT
    if payload.get('failed_stage'):
        body += f'\n\nFailed stage: {payload["failed_stage"]}'
    if payload.get('build_url'):
        body += f'\n\nBuild log: {payload["build_url"]}'
    return body


def record_pipeline_failure(payload: dict[str, Any], project: str, *,
                             source_message_id: Optional[str] = None) -> dict[str, Any]:
    """Resolve the failed build's pull requests, append the failure comment
    to each work item resolved, and publish the retry for ScrumMaster with
    the canonical `workItemId`. ScrumMaster's own retry handler then
    redispatches that work item's recorded owner.

    `core` publishes one retry per resolved work item, onto the project's
    gateway stream (`vertair:gateway:<project>`, kind `gateway_operation`).
    ScrumMaster tells `core`'s retry from Jenkins' by that canonical
    `workItemId`, which only `core`'s carries.

    A failure marked `infrastructure` gets its own comment and publishes no
    retry (delivery-monitoring.md REQ-07). A pull request that no work item
    recorded is surfaced, marked or not (REQ-08)."""
    message = f'pipeline_retry {source_message_id or "(no source messageId)"}'
    work_item_ids, unclaimed_references = resolve_references(payload, message=message)

    infrastructure = unclaimed.is_infrastructure_failure(payload)
    body = infrastructure_comment_body(payload) if infrastructure else failure_comment_body(payload)
    client = None
    stream = registry.gateway_stream_name(project)

    for work_item_id in work_item_ids:
        # Through `core`'s one comment path, author `jenkins`, keyed
        # `<sourceMessageId>:<workItemId>` so a redelivery — or a re-relay
        # of the same Jenkins message — adds none, and N items get N
        # comments.
        store.append_comment(
            work_item_id, PIPELINE_FAILURE_AUTHOR, body,
            source_message_id=f'{source_message_id}:{work_item_id}' if source_message_id else None,
        )
        if infrastructure:
            continue

        if client is None:
            client = redis_client.new_client()
        retry_payload = {
            'type': 'pipeline_retry',
            'workItemId': str(work_item_id),
            'build_url': payload.get('build_url'),
            'build_number': payload.get('build_number'),
        }
        # The failing stage and the log's tail, so the redispatched agent has
        # the failure itself and not only a link it cannot open. Present only
        # when the build message carried them.
        if payload.get('failed_stage'):
            retry_payload['failed_stage'] = payload['failed_stage']
        failure_log = bounded_failure_log(payload)
        if failure_log:
            retry_payload['failure_log'] = failure_log
        retry_envelope = envelope_module.build_envelope(
            envelope_module.Kind.GATEWAY_OPERATION,
            registry.normalize_project_name(project),
            payload=retry_payload,
        )
        publish(
            client, stream, retry_envelope,
            # The retry for one (work item, source message) pair is one
            # logical message: a redelivered command republishes nothing,
            # and ScrumMaster's own per-(work item, build) dedupe is the
            # second line rather than the only one.
            dedupe_key=f'pipeline-retry:{source_message_id}:{work_item_id}' if source_message_id else None,
        )

    # Last, so that a comment that fails here holds back no retry above.
    unclaimed.surface(unclaimed_references, payload, project, event=unclaimed.FAILURE,
                      source_message_id=source_message_id)

    return {'workItemIds': work_item_ids}
