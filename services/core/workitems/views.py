"""
The external HTTP API: a direct query interface, plus
human-/external-facing interfaces that may write directly to the datastore,
subject to the Jira-mode restriction on canonical fields. Direct
port of the Node service's src/httpApi.js — intentionally a thin HTTP
surface: every request still goes through store.py/readstore.py, which is
where access logging, write-gating, and
history all actually happen.

Preserves services/scrummaster/src/canonicalWorkItems.js's expected HTTP contract
EXACTLY: same paths, same methods, same status codes, same JSON response
shapes (see serializers.py's module comment) — see the final report for
confirmation this was achieved with no endpoint requiring a scrummaster-
side change.
"""

from __future__ import annotations

import json
import os
import re

from django.http import JsonResponse
from django.views.decorators.csrf import csrf_exempt
from django.views.decorators.http import require_http_methods

from artifacts import credentials
from artifacts.models import SCOPE_STATUS
from library import auth

from . import (
    authorship, jira_client, parking, pass_records, project_config, readstore, registry, relay, release_steps,
    releases, store, story_gate, write_gate,
)
from .models import ProjectConfig
from .envelope import Kind, build_envelope
from .serializers import (
    serialize_work_item, serialize_work_item_full, serialize_work_item_with_associations,
    serialize_work_item_with_references,
)
from .streams import classify_health, health as stream_health, publish

CLIENT_ERROR_CODES = {
    'VALIDATION_ERROR', 'ASSIGNMENT_REJECTED', 'DEPENDENCY_GATE_REJECTED', 'WRITE_GATE_REJECTED',
    'RELEASE_GATE_REJECTED', 'EXPECTED_STATUS_MISMATCH', 'RELEASE_STEP_CONFLICT',
}
# The client errors that are a conflict with the present state: answered 409,
# where every other one is answered 400.
CONFLICT_CODES = {'WRITE_GATE_REJECTED', 'EXPECTED_STATUS_MISMATCH', 'RELEASE_STEP_CONFLICT'}


def _error_response(err: Exception):
    code = getattr(err, 'code', None)
    if code in CLIENT_ERROR_CODES:
        status = 409 if code in CONFLICT_CODES else 400
        return JsonResponse({'error': code, 'message': str(err)}, status=status)
    print(f'[views] unexpected error: {err!r}')
    return JsonResponse({'error': 'INTERNAL_ERROR'}, status=500)


def health(request):
    """Report on this service's own inbound-webhook consumer group
    health (the Jira ingestion path, now that this service
    owns it — see jira_webhook below) and the outbox relay's
    health, mirroring the depth services/scrummaster/src/server.js's own /health
    already provides for its streams. It also returns ``a2aRecord``, the row
    count and size of the five A2A message-record tables. Previously a bare
    {"status": "ok"} stub."""
    from .webhook_consumer import WEBHOOK_GROUP

    client = registry_redis_client()
    reports = []
    for project_name in registry.get_project_names():
        webhook = stream_health(client, registry.webhook_stream_name(project_name), WEBHOOK_GROUP)
        reports.append({**webhook, 'status': classify_health(webhook)})

    relay_report = relay_health(client)
    reports.append(relay_report)

    overall = 'unhealthy' if any(r['status'] == 'unhealthy' for r in reports) \
        else 'degraded' if any(r['status'] == 'degraded' for r in reports) \
        else 'ok'
    status_code = 503 if overall == 'unhealthy' else 200
    return JsonResponse({'status': overall, 'streams': reports, 'a2aRecord': a2a_record_volume()},
                        status=status_code)


# durable-a2a-message-record.md §4, "Volume": the A2A tables, in the order a
# record is built from them.
A2A_TABLES = ('a2a_task', 'a2a_message', 'a2a_artifact', 'a2a_conflict', 'a2a_verdict')


def a2a_record_volume() -> list[dict]:
    """Each A2A table's row count and size (``pg_total_relation_size``: the
    table, its indexes and its TOAST data), for the health view. Informational
    only: it sets no health status, since no row count is unhealthy."""
    from django.db import connection

    volume = []
    with connection.cursor() as cursor:
        for table in A2A_TABLES:
            cursor.execute(f'SELECT count(*), pg_total_relation_size(%s) FROM {table}', [table])
            row_count, size_bytes = cursor.fetchone()
            volume.append({'table': table, 'rowCount': row_count, 'sizeBytes': size_bytes})
    return volume


def registry_redis_client():
    from .redis_client import get_client
    return get_client()


def relay_health(client) -> dict:
    """The outbox relay has no consumer group of its own (it's a
    plain poll-and-publish loop, not a Streams consumer) — health is
    instead "is there a growing backlog of unpublished rows," using the
    oldest unpublished row's age as the same kind of staleness signal
    stream_health's oldestPendingAgeMs already reports for a consumer
    group."""
    from django.utils import timezone

    from .models import OutboxEvent

    oldest = OutboxEvent.objects.filter(published_at__isnull=True).order_by('created_at').first()
    unpublished_count = OutboxEvent.objects.filter(published_at__isnull=True).count()
    age_ms = None
    if oldest is not None:
        age_ms = int((timezone.now() - oldest.created_at).total_seconds() * 1000)

    threshold_ms = 10 * 60 * 1000
    status = 'unhealthy' if client is None else 'degraded' if (age_ms or 0) > threshold_ms else 'healthy'
    return {'component': 'outbox-relay', 'unpublishedCount': unpublished_count, 'oldestUnpublishedAgeMs': age_ms, 'status': status}


# canonical-delivery-state.md REQ-11 — Jira's own link-creation event,
# whose body carries `issueLink` and no `issue`.
ISSUE_LINK_CREATED_EVENT = 'issuelink_created'


def _route_webhook_project(jira_project_key, jira_project_name):
    """The Vertair project a Jira webhook belongs to.

    canonical-delivery-state.md REQ-10: a webhook whose
    `issue.fields.project.key` equals a `ProjectConfig.jira_project_key` is
    routed to THAT ROW'S project, "before falling back to the project name,
    because a Jira project's name need not match its Vertair project's".
    Up to v5.1 the name was the only route, so a Jira project named
    anything else reached a project this service had never heard of and
    every webhook for it was recorded as an untracked event.

    Returns None when neither identifies a project, which is the 400 the
    caller returns."""
    if jira_project_key:
        row = ProjectConfig.objects.filter(jira_project_key=jira_project_key).first()
        if row is not None:
            return row.project
    return jira_project_name or jira_project_key or None


@csrf_exempt
@require_http_methods(['POST'])
def jira_webhook(request):
    """Amended 2026-09-09 — Django is
    Vertair's sole external-facing surface; this replaces
    services/scrummaster/src/server.js's deleted `POST /webhook/jira` route.

    Durably enqueues the raw webhook onto the SAME `vertair:webhooks:{project}`
    Redis Stream, using the SAME envelope/dedupe-key shape server.js used to
    produce, before ever acknowledging receipt — this is the
    acceptance test: a Django/core kill immediately after this
    durable enqueue must not lose the event."""
    secret = os.environ.get('WEBHOOK_SECRET')
    if secret:
        if request.GET.get('secret') != secret:
            return JsonResponse({'error': 'Unauthorized'}, status=401)
    else:
        print('[views] WEBHOOK_SECRET not set — accepting all webhook requests')

    try:
        body = json.loads(request.body or b'{}')
    except (json.JSONDecodeError, UnicodeDecodeError):
        return JsonResponse({'error': 'Invalid JSON body'}, status=400)

    event = body.get('webhookEvent')
    issue = body.get('issue')

    if event == ISSUE_LINK_CREATED_EVENT:
        # canonical-delivery-state.md REQ-11 — this body "carries
        # `issueLink` and no `issue`", which this view refused up to v5.1.
        # The source issue is read with `get_issue` ("Jira's
        # `/issue/{idOrKey}` takes an id") only to learn which Jira project
        # the link is in, so the event can be routed and enqueued like any
        # issue event; the pair itself is reconciled by the consumer, which
        # reads each end's key for itself.
        link = body.get('issueLink') or {}
        source_issue_id = link.get('sourceIssueId')
        if not link.get('id') or not source_issue_id:
            return JsonResponse({'error': 'Missing issueLink.id or issueLink.sourceIssueId'}, status=400)
        try:
            source_issue = jira_client.get_issue(str(source_issue_id)) or {}
        except Exception as err:
            # Jira will retry a non-2xx, and the event is not lost.
            print(f'[views] Could not read issueLink source issue {source_issue_id}: {err!r}')
            return JsonResponse({'error': 'Failed to resolve the issue link\'s source issue'}, status=502)
        project_name = _route_webhook_project(source_issue.get('project'), source_issue.get('projectName'))
        if not project_name:
            return JsonResponse({'error': 'Missing issueLink source issue project'}, status=400)
        dedupe_key = f'webhook:issuelink_created:{link["id"]}'
        subject = f'issue link {link["id"]}'
        payload = {'event': event, 'issue': None, 'body': body}
    else:
        if not event or not issue or not issue.get('key'):
            return JsonResponse({'error': 'Missing webhookEvent or issue'}, status=400)

        issue_fields = issue.get('fields') or {}
        project_field = issue_fields.get('project') or {}
        project_name = _route_webhook_project(project_field.get('key'), project_field.get('name'))
        if not project_name:
            return JsonResponse({'error': 'Missing issue.fields.project'}, status=400)

        # Stable across Jira's own redelivery of the same event — built from
        # fields Jira itself supplies for this delivery, not a value we mint.
        changelog_id = (body.get('changelog') or {}).get('id')
        dedupe_seed = ':'.join(
            str(part) for part in (event, issue['key'], body.get('timestamp'), changelog_id) if part
        )
        dedupe_key = f'webhook:{dedupe_seed}'
        subject = issue['key']
        payload = {'event': event, 'issue': issue, 'body': body}

    try:
        client = registry_redis_client()
        stream = registry.webhook_stream_name(project_name)
        envelope = build_envelope(
            Kind.WEBHOOK_EVENT,
            registry.normalize_project_name(project_name),
            payload=payload,
        )
        result = publish(client, stream, envelope, dedupe_key=dedupe_key)
        return JsonResponse({'received': True, 'deduped': result['deduped']})
    except Exception as err:
        # Do not report success if the event was never durably enqueued —
        # Jira will retry a non-2xx response.
        print(f'[views] Failed to durably enqueue webhook for {subject}: {err!r}')
        return JsonResponse({'error': 'Failed to durably accept event'}, status=502)


@require_http_methods(['GET'])
def project_mode(request, project: str):
    mode = project_config.get_mode(project)
    return JsonResponse(mode)


@require_http_methods(['GET'])
def parked_items(request, project: str):
    """verdict-check-and-rework.md REQ-08: each item of the project that is
    parked now or whose marker was ever cleared, with its open marker and its
    newest clearing. ScrumMaster reads here that an item is parked or was
    resumed, because the work-item reads do not say it (REQ-09)."""
    readstore.log_access('listParkedItems', project=project, actor=request.headers.get('X-Actor', 'http-client'))
    return JsonResponse([{
        'workItemId': str(item_id),
        'parked': marker and {
            'cause': marker.cause,
            'causeKey': marker.cause_key,
            'reason': marker.reason,
            'parkedAt': marker.parked_at.isoformat(),
            'verificationId': str(marker.verification_id) if marker.verification_id else None,
            'pullRequest': marker.pull_request,
        },
        'lastCleared': cleared and {
            'at': cleared.cleared_at.isoformat(), 'how': cleared.cleared_how, 'actor': cleared.cleared_by,
        },
    } for item_id, marker, cleared in parking.project_markers(project)], safe=False)


@require_http_methods(['GET'])
def newest_beta_deployment(request, project: str):
    """story-gate.md REQ-04: what Beta runs, for ScrumMaster's dispatch of a
    story check. `null` when nothing was ever deployed."""
    readstore.log_access('newestBetaDeployment', project=project, actor=request.headers.get('X-Actor', 'http-client'))
    record = story_gate.deployments(project).first()
    return JsonResponse(record and {
        'deployedSha': record.deployed_sha,
        'buildIdentifier': record.build_identifier,
        'betaUrl': record.beta_url or None,
        'recordedAt': record.recorded_at.isoformat(),
    }, safe=False)


@require_http_methods(['GET'])
def get_work_item(request, work_item_id):
    actor = request.headers.get('X-Actor', 'http-client')
    full = request.GET.get('full') == 'true'
    if full:
        result = readstore.get_work_item_full(work_item_id, actor=actor)
        if not result:
            return JsonResponse({'error': 'not found'}, status=404)
        # Agent Runtime REQ-13: the status's baseline, so a custom status
        # whose baseline is `cancelled` reads as a cancel.
        return JsonResponse({**serialize_work_item_full(result), 'baseline': store.work_item_baseline(result['item'])})

    item = readstore.get_work_item(work_item_id, actor=actor)
    if not item:
        return JsonResponse({'error': 'not found'}, status=404)
    specification_link = readstore.get_specification_link(work_item_id, actor=actor)
    artifact_links = readstore.list_artifact_links(work_item_id, actor=actor)
    return JsonResponse({**serialize_work_item_with_references(item, specification_link, artifact_links),
                         'baseline': store.work_item_baseline(item)})


@require_http_methods(['GET'])
def get_a2a_task(request, task_id: str):
    """durable-a2a-message-record.md REQ-06: a Task's full durable A2A
    record — every message with its verdict, reason, ``finishedState`` and
    outcome, verdicts whose message is not yet archived, the state history
    and the current ``state`` derived at this read. A direct read, recorded
    in ``access_log``.

    Verdict Check and Rework REQ-01: the answer also has ``values``, an
    object keyed by value name that holds the thread's ``qe-report`` and
    ``qe-verdict``, each as ``{"value": ..., "recordedAt": "<ISO time>"}``,
    and no other value of the thread. A value that is not set has no key; a
    Task with neither, or with no thread, has ``{}``. Every other field is
    as before."""
    actor = request.headers.get('X-Actor', 'http-client')
    if 'Authorization' in request.headers:
        # Agent Runtime REQ-03: a runtime reads with its project's token, and
        # a task of another project is refused before it is read.
        project, refusal = auth.authenticate_project(request)
        if refusal is not None:
            return refusal
        owner = store.thread_project(task_id)
        if owner is not None and owner != project:
            return JsonResponse({'error': 'other-project', 'message': f'task {task_id} belongs to another project'},
                                status=403)
    record = store.get_a2a_task(task_id, actor=actor)
    if record is None:
        return JsonResponse({'error': 'not found'}, status=404)
    return JsonResponse(record)


@require_http_methods(['GET'])
def get_decision_record(request, decision_id: str):
    """decision-records.md REQ-11: one decision record, with its premises,
    options, sources, linked work item ids and both supersession directions.
    A direct read, recorded in `decision_access_log` (a missing id too, with
    a null `decision_id`), not in Streams. Reads only: a record is written by
    the `recordDecision` command and nowhere else (REQ-07)."""
    actor = request.headers.get('X-Actor', 'http-client')
    record = store.get_decision_record(decision_id, actor=actor)
    if record is None:
        return JsonResponse({'error': 'not found'}, status=404)
    return JsonResponse(record)


@require_http_methods(['GET'])
def list_decision_records(request):
    """decision-records.md REQ-11: every matching record in `decided_at`
    order, filtered by `?project=` and `?workItemId=` when given; not paged.
    Recorded in `decision_access_log` with a null `decision_id`."""
    actor = request.headers.get('X-Actor', 'http-client')
    try:
        records = store.list_decision_records(
            project=request.GET.get('project') or None, work_item_id=request.GET.get('workItemId') or None,
            actor=actor,
        )
    except store.ValidationError as err:
        return _error_response(err)
    return JsonResponse({'decisionRecords': records})


@require_http_methods(['GET'])
def list_a2a_tasks(request):
    """durable-a2a-message-record.md REQ-11: the paged, changed-since
    enumeration of A2A Tasks, each with its full record. ``?cursor=`` is the
    ``nextCursor`` of the previous page (empty: every Task), ``?limit=`` the
    page size. Writes no access-log row, so a rebuild does not write one per
    Task."""
    try:
        limit = int(request.GET.get('limit', '50'))
    except ValueError:
        return _error_response(store.ValidationError('limit must be a positive integer'))
    try:
        result = store.list_a2a_tasks(request.GET.get('cursor') or None, limit=limit)
    except store.ValidationError as err:
        return _error_response(err)
    return JsonResponse(result)


def _enumeration_response(request, enumerate_changed):
    """The shared body of the three corpus-indexing.md REQ-11 routes:
    ``?cursor=`` is the ``nextCursor`` of the previous page (empty: every
    record), ``?limit=`` the page size. Writes no access-log row."""
    try:
        limit = int(request.GET.get('limit', '50'))
    except ValueError:
        return _error_response(store.ValidationError('limit must be a positive integer'))
    try:
        result = enumerate_changed(request.GET.get('cursor') or None, limit=limit)
    except store.ValidationError as err:
        return _error_response(err)
    return JsonResponse(result)


@require_http_methods(['GET'])
def changed_work_items(request):
    """corpus-indexing.md REQ-11: the paged, changed-since enumeration of
    work items, each with its history and links."""
    return _enumeration_response(request, store.list_work_items_changed)


@require_http_methods(['GET'])
def changed_work_item_comments(request):
    """corpus-indexing.md REQ-11: the paged, changed-since enumeration of
    work-item comments."""
    return _enumeration_response(request, store.list_work_item_comments_changed)


@require_http_methods(['GET'])
def changed_delivery_artifacts(request):
    """corpus-indexing.md REQ-11: the paged, changed-since enumeration of
    delivery artifacts."""
    return _enumeration_response(request, store.list_delivery_artifacts_changed)


@require_http_methods(['GET'])
def list_work_items(request):
    """`specArtifactId`/`requirementId` are work-items.md REQ-06's forward
    query (see urls.py's module docstring) — when either is supplied, each
    result is serialized with its specification link and REQ-06 delivery
    associations included, per that requirement's acceptance. Absent both,
    behavior (and response shape) is unchanged.

    `pullRequest` is Pull Request Verification REQ-04's filter: the items of
    `project` that record this pull request, in the order in which they
    recorded it, in the same row shape. The reference is normalized, and
    only a pull-request association matches. An empty or unknown reference
    gives an empty list and logs no error; `pullRequest` without `project`
    is refused with 400. It combines with the other filters. Absent, the
    answer is unchanged."""
    actor = request.headers.get('X-Actor', 'http-client')
    spec_artifact_id = request.GET.get('specArtifactId')
    requirement_id = request.GET.get('requirementId')
    pull_request = request.GET.get('pullRequest')
    if pull_request is not None and not request.GET.get('project'):
        return _error_response(store.ValidationError('pullRequest needs project: give the project whose work items to read'))
    rows = readstore.list_work_items(
        project=request.GET.get('project'),
        status=request.GET.get('status'),
        assignee_agent_id=request.GET.get('assigneeAgentId'),
        assignee_user=request.GET.get('assigneeUser'),
        parent_id=request.GET.get('parentId'),
        spec_artifact_id=spec_artifact_id,
        requirement_id=requirement_id,
        pull_request=pull_request,
        actor=actor,
    )
    if spec_artifact_id or requirement_id:
        return JsonResponse([serialize_work_item_with_associations(r) for r in rows], safe=False)
    return JsonResponse([serialize_work_item(r) for r in rows], safe=False)


@require_http_methods(['GET'])
def get_specification_link_for_delivery_artifact(request, work_item_artifact_id):
    """work-items.md REQ-06 (AC-04) — backward traceability. Addressed by
    the `work_item_artifact` association's OWN id (the delivery-evidence
    row REQ-06 already links a work item forward to what it produced), not
    by the work item's id — see urls.py's module docstring."""
    actor = request.headers.get('X-Actor', 'http-client')
    result = readstore.get_specification_link_for_delivery_artifact(work_item_artifact_id, actor=actor)
    if result is None:
        return JsonResponse({'error': 'not found'}, status=404)
    return JsonResponse(result)


@csrf_exempt
@require_http_methods(['POST'])
def admin_create_work_item(request):
    try:
        actor = request.headers.get('X-Actor', 'external-api')
        body = json.loads(request.body or b'{}')
        item = store.create_work_item(body, actor=actor, origin=write_gate.Origins.EXTERNAL_API)
        return JsonResponse(serialize_work_item(item), status=201)
    except Exception as err:
        return _error_response(err)


@csrf_exempt
@require_http_methods(['POST'])
def admin_transition_work_item(request, work_item_id):
    """canonical-delivery-state.md REQ-09, "Callers state no mode" — the
    external API is a MACHINE caller (at the pin its only callers outside
    tests are Jenkins' posts), so `route` pushes its write in Jira mode
    rather than refusing it. This view holds no transaction of its own
    (`ATOMIC_REQUESTS` is off, and nothing here opens one), which is what
    lets the push run in-process: a failed post then returns an error to
    the caller and records nothing, instead of being registered for after a
    commit nobody is waiting on.

    On a push `transition_status` returns the posted result rather than a
    work-item row, and this returns 202: the canonical row has not changed
    and will not until Jira's webhook returns. It passes no
    `completion_key`, so the write is not deduplicated — as in local
    mode.

    The body's optional `expectedStatus` refuses the transition with 409 when
    the item is at another status (projection-integrity.md REQ-08). A
    recorded transition's answer carries `statusChanged`, false when the item
    was already at the requested status (REQ-09); a pushed one's does not."""
    try:
        actor = request.headers.get('X-Actor', 'external-api')
        body = json.loads(request.body or b'{}')
        result = store.transition_status(work_item_id, body.get('status'), actor=actor,
                                          origin=write_gate.Origins.EXTERNAL_API,
                                          expected_status=body.get('expectedStatus'))
        if isinstance(result, dict):
            return JsonResponse(result, status=202)
        return JsonResponse({**serialize_work_item(result), 'statusChanged': result.status_changed})
    except Exception as err:
        return _error_response(err)


@csrf_exempt
@require_http_methods(['POST'])
def admin_cut_release(request, work_item_id):
    """The release-candidate job's question before it cuts anything (Release
    in Vertair REQ-03): may the commit that it pinned be this release's
    candidate? `releases.decide_cut` decides. Each of its three decisions is
    an answer with status 200, because the job reads any other status as a
    failure: `{"decision": "cut", "candidateSha"}`, `{"decision": "refused"}`
    or `{"decision": "not-requested"}`."""
    try:
        return JsonResponse(releases.decide_cut(work_item_id, json.loads(request.body or b'{}')))
    except json.JSONDecodeError:
        return JsonResponse({'error': 'VALIDATION_ERROR', 'message': 'the body is not JSON'}, status=400)
    except Exception as err:
        return _error_response(err)


@csrf_exempt
@require_http_methods(['POST'])
def admin_record_release_step(request, work_item_id):
    """The production job reports each step of a release after it is done
    (Release in Vertair REQ-09 and REQ-10): the merge, the deployment and the
    tag. `release_steps.record_step` writes each value once. The answer has
    status 200 and holds the three values as recorded. Another value than the
    recorded one is refused with 409, and a malformed step with 400."""
    try:
        return JsonResponse(release_steps.record_step(work_item_id, json.loads(request.body or b'{}')))
    except json.JSONDecodeError:
        return JsonResponse({'error': 'VALIDATION_ERROR', 'message': 'the body is not JSON'}, status=400)
    except Exception as err:
        return _error_response(err)


@csrf_exempt
@require_http_methods(['POST'])
def admin_record_release_candidate(request, work_item_id):
    """The writeback target for the release-candidate Jenkins job's results
    (Candidate SHA, Build Identifier, Preview URL, and — when a native build
    ran — `nativeBuildUrl` and `nativeBuildStatus`), called by Jenkins in
    every mode (canonical-delivery-state.md REQ-06): `jenkins.yaml` makes
    one unconditional POST to this endpoint, with no per-mode branch, and
    never writes to a tracker itself.

    `store.report_release_candidate` routes it, origin EXTERNAL_API
    (release-mode-parity.md REQ-13): in local mode it records the build of
    the candidate that the cut recorded, refuses a report of any other, and
    moves the Release to `in-review` (REQ-09); in Jira mode the writer
    pushes the three fields to the Release ticket in one edit and records
    nothing, and this returns 202, since the canonical row changes only when
    Jira's webhook returns. Either way the native build becomes one comment
    (REQ-12). This view holds no transaction, so a failed push returns its
    error to the job.

    The report is accepted only for a Release `core` holds at `in-progress`
    (REQ-09). For any other status the store refuses it before anything is
    recorded, commented or pushed, and this returns 400 `VALIDATION_ERROR`,
    which fails the job's `curl -sf` visibly."""
    try:
        actor = request.headers.get('X-Actor', 'jenkins')
        body = json.loads(request.body or b'{}')
        if not body.get('candidateSha'):
            return JsonResponse({'error': 'VALIDATION_ERROR', 'message': 'candidateSha is required'}, status=400)
        result = store.report_release_candidate(
            work_item_id, candidate_sha=body['candidateSha'], build_identifier=body.get('buildIdentifier'),
            preview_url=body.get('previewUrl'), native_build_url=body.get('nativeBuildUrl'),
            native_build_status=body.get('nativeBuildStatus'), actor=actor,
            origin=write_gate.Origins.EXTERNAL_API,
        )
        if isinstance(result, dict):
            return JsonResponse(result, status=202)
        return JsonResponse(serialize_work_item(result))
    except Exception as err:
        return _error_response(err)


@csrf_exempt
@require_http_methods(['POST'])
def admin_add_comment(request, work_item_id):
    """The one comment path, from the external API (REQ-09). Like the
    transition above, this view holds no transaction, so in Jira mode the
    writer posts in-process and a failed post returns its error to the
    caller with nothing recorded. A posted comment returns 202 and no row:
    the comment reaches `core` on its own `comment_created` webhook. The
    body's `sourceMessageId` deduplicates it in both modes — as the row's
    key in local mode, as the writer's completion key in Jira mode."""
    try:
        actor = request.headers.get('X-Actor', 'external-api')
        body = json.loads(request.body or b'{}')
        comment = store.append_comment(
            work_item_id, actor, body.get('body'),
            reference_file=body.get('referenceFile'), reference_function=body.get('referenceFunction'),
            source_message_id=body.get('sourceMessageId'),
            origin=write_gate.Origins.EXTERNAL_API,
        )
        if comment.get('id') is None and comment.get('posted'):
            return JsonResponse(comment, status=202)
        return JsonResponse(comment, status=201)
    except Exception as err:
        return _error_response(err)


# ---------------------------------------------------------------------------
# Shovel Ready Audit Story (v8.2): start-pass, record-pass and the two reads
# ---------------------------------------------------------------------------

UP_TO_PATTERN = re.compile(r'^[0-9a-f]{4,40}$')


def _pass_caller(request):
    """The calling agent's credential, authenticated as the status call
    authenticates it (``credentials.authenticate`` and the existing ``status``
    scope), or the refusal to answer with. The agent id is the credential's
    name, never the body's (REQ-10)."""
    credential = credentials.authenticate(request)
    if credential is None:
        return None, JsonResponse({'error': 'authentication required'}, status=401)
    if SCOPE_STATUS not in credential.scopes:
        return None, JsonResponse({'error': f'this credential lacks the {SCOPE_STATUS} scope'}, status=403)
    return credential, None


def _pass_body(request) -> dict:
    body = json.loads(request.body or b'{}')
    if not isinstance(body, dict):
        raise ValueError('body must be an object')
    return body


def _pass_refusal(err: pass_records.PassRefused) -> JsonResponse:
    return JsonResponse({'error': err.code, 'message': str(err), **err.detail}, status=err.http_status)


@csrf_exempt
@require_http_methods(['POST'])
def start_pass(request, work_item_id):
    """``POST /work-items/<task>/start-pass`` (REQ-06): a PM Agent's first
    call on an ``audit-pass`` task. Body: ``sessionId``, ``kind`` (``full`` or
    ``verification``), ``model``, and for a verification pass
    ``previousCommit``; ``agentId`` and ``actor`` are ignored. Answers 201
    with the open pass record (commit C and the snapshot), 409
    ``session-authored-document`` with the evidence on REQ-08's refusal, or
    the refusal's code."""
    credential, refusal = _pass_caller(request)
    if refusal is not None:
        return refusal
    try:
        result = pass_records.start_pass(work_item_id, credential.name, _pass_body(request))
    except ValueError as err:
        return JsonResponse({'error': str(err)}, status=400)
    except pass_records.PassRefused as err:
        return _pass_refusal(err)
    if isinstance(result, pass_records.Refusal):
        return JsonResponse({
            'error': 'session-authored-document',
            'message': 'the calling session appears among the authors of an audited document',
            'evidence': result.evidence, 'record': pass_records.serialize(result.record),
            'nextTaskId': result.next_task_id,
        }, status=409)
    return JsonResponse(pass_records.serialize(result), status=201)


@csrf_exempt
@require_http_methods(['POST'])
def record_pass(request, work_item_id):
    """``POST /work-items/<task>/record-pass`` (REQ-13): the pass's verdict.
    Body: ``sessionId`` and ``verdict`` (``Pass`` or ``Fail``). Idempotent on
    the pass record; answers 200 with it, or the refusal's code."""
    credential, refusal = _pass_caller(request)
    if refusal is not None:
        return refusal
    try:
        record = pass_records.record_pass(work_item_id, credential.name, _pass_body(request))
    except ValueError as err:
        return JsonResponse({'error': str(err)}, status=400)
    except pass_records.PassRefused as err:
        return _pass_refusal(err)
    return JsonResponse(pass_records.serialize(record))


@require_http_methods(['GET'])
def list_pass_records(request, work_item_id):
    """``GET /work-items/<story>/pass-records`` (REQ-10): every pass record
    of the audit story, all outcomes, oldest first."""
    return JsonResponse(pass_records.records_for_story(work_item_id), safe=False)


@require_http_methods(['GET'])
def document_authors(request, artifact_id):
    """``GET /document-authors/<artifact>[?upTo=<commit>]`` (REQ-09): every
    authorship row of a library document up to the commit (``main``'s head
    when none is given)."""
    from artifacts.models import Artifact
    from library import gitrepo

    artifact = Artifact.objects.filter(id=artifact_id).first()
    if artifact is None:
        return JsonResponse({'error': 'not found'}, status=404)
    up_to = request.GET.get('upTo') or None
    if up_to is not None and not UP_TO_PATTERN.match(up_to):
        return JsonResponse({'error': 'upTo must be a commit id'}, status=400)
    try:
        rows = authorship.authors(artifact, up_to)
    except authorship.NotAGitDocument as err:
        return JsonResponse({'error': 'not-a-library-document', 'message': str(err)}, status=400)
    except gitrepo.GitError:
        return JsonResponse({'error': 'unknown-commit', 'message': f'{up_to or "main"} does not resolve'}, status=400)
    return JsonResponse({'artifactId': str(artifact.id), 'upTo': up_to, 'authors': rows})


# ---------------------------------------------------------------------------
# Agent Runtime (v10.1): the runtime's thread routes (agent-runtime.md REQ-03,
# REQ-05, REQ-09, REQ-11, REQ-12, REQ-13)
# ---------------------------------------------------------------------------
#
# Each takes the project's token as a bearer token (``auth.authenticate_project``,
# 401 without a live one). Core derives the project from it, never from the
# request, and refuses a thread of another project with 403
# (``store.ThreadRefused``) before reading or writing anything of it.

def _thread_body(request) -> dict:
    try:
        body = json.loads(request.body or b'{}')
    except ValueError:
        raise store.ThreadRefused(400, 'invalid', 'the body is not JSON') from None
    if not isinstance(body, dict):
        raise store.ThreadRefused(400, 'invalid', 'the body must be a JSON object')
    return body


def _thread_call(request, call, *, status: int = 200):
    """Authenticate the project token, run ``call(project)`` and answer its
    result, or the refusal."""
    project, refusal = auth.authenticate_project(request)
    if refusal is not None:
        return refusal
    try:
        result = call(project)
    except store.ThreadRefused as err:
        return JsonResponse({'error': err.code, 'message': str(err), **err.detail}, status=err.http_status)
    return JsonResponse(result, status=status, safe=False)


@csrf_exempt
@require_http_methods(['POST'])
def thread_steps(request, task_id: str):
    """``POST /a2a/tasks/<task>/steps`` (REQ-03): record a step's start,
    before its turn is launched. Answers 201 with the step, whose ``id`` the
    end is recorded under; 409 ``duplicate-message`` with the existing step
    for an inbound ``messageId`` the thread already has a step for."""
    return _thread_call(request, lambda project: store.start_thread_step(task_id, project, _thread_body(request)),
                        status=201)


@csrf_exempt
@require_http_methods(['PATCH'])
def thread_step(request, task_id: str, step_id):
    """``PATCH /a2a/tasks/<task>/steps/<step>`` (REQ-03, REQ-13): record the
    step's end and answer the stored record; 409 ``step-ended`` for a step
    whose end is already recorded, which is not changed."""
    return _thread_call(request, lambda project: store.end_thread_step(task_id, step_id, project,
                                                                       _thread_body(request)))


@csrf_exempt
@require_http_methods(['POST', 'PUT', 'DELETE'])
def thread_lease(request, task_id: str):
    """``POST``, ``PUT``, ``DELETE /a2a/tasks/<task>/lease`` (REQ-05): take,
    renew or release the thread's lease. Take and renew answer the lease
    with the work item's ``status`` and ``baseline`` (REQ-13)."""
    if request.method == 'POST':
        return _thread_call(request, lambda project: store.take_thread_lease(task_id, project, _thread_body(request)),
                            status=201)
    if request.method == 'PUT':
        return _thread_call(request, lambda project: store.renew_thread_lease(task_id, project, _thread_body(request)))
    return _thread_call(request, lambda project: store.release_thread_lease(
        task_id, project, {'leaseId': request.GET.get('leaseId'), **_thread_body(request)}))


@csrf_exempt
@require_http_methods(['GET', 'PUT', 'DELETE'])
def thread_value(request, task_id: str, key: str):
    """``GET``, ``PUT``, ``DELETE /a2a/tasks/<task>/values/<key>`` (REQ-11):
    the body and the answer are the JSON value itself, or ``null`` for an
    unset key. A ``PUT`` of ``null`` deletes the key."""
    if request.method == 'GET':
        return _thread_call(request, lambda project: store.get_thread_value(task_id, project, key))
    if request.method == 'DELETE':
        return _thread_call(request, lambda project: store.delete_thread_value(task_id, project, key))

    def put(project):
        try:
            value = json.loads(request.body)
        except ValueError:
            raise store.ThreadRefused(400, 'invalid', 'the body must be a JSON value') from None
        return store.set_thread_value(task_id, project, key, value)
    return _thread_call(request, put)


@csrf_exempt
@require_http_methods(['POST'])
def thread_children(request, task_id: str):
    """``POST /a2a/tasks/<task>/children`` (REQ-09): create a child thread
    for the relationship ``as`` with its initial ``arguments``. Answers 201
    with the child's ``id``; its parent and project come from the parent and
    the token."""
    return _thread_call(request, lambda project: store.create_child_thread(task_id, project, _thread_body(request)),
                        status=201)


@require_http_methods(['GET'])
def get_thread(request, thread_id: str):
    """``GET /a2a/threads/<thread>`` (REQ-09): a thread with its steps,
    messages, parent link, children by relationship name, and values."""
    return _thread_call(request, lambda project: store.get_thread(thread_id, project))
