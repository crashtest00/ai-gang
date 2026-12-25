"""
A project's activity (quota-aware-dispatch.md REQ-07; delivery-monitoring.md
REQ-08): what happened in a project that no work item holds.

`record_activity` is the one writer. Core's own code calls it directly, and
the `recordActivity` command reaches it through `record_activity_command`.
"""

from __future__ import annotations

from datetime import datetime, timezone as dt_timezone
from typing import Any

from django.utils.dateparse import parse_datetime

from . import registry, store
from .models import ProjectActivity

# How many rows the activity read answers with.
LATEST_ROWS = 20


def record_activity(project: str, kind: str, occurred_at: datetime, detail: dict[str, Any],
                    source_message_id: str) -> dict[str, Any]:
    """Add one row. A `source_message_id` that is already recorded adds
    nothing and raises nothing, whichever writer came first."""
    problems = []
    if not (isinstance(kind, str) and kind.strip() and len(kind) <= ProjectActivity.KIND_MAX_LENGTH):
        problems.append(f'kind must be a non-empty text of at most {ProjectActivity.KIND_MAX_LENGTH} characters')
    if not isinstance(detail, dict):
        problems.append('detail must be an object')
    if not (isinstance(source_message_id, str) and source_message_id):
        problems.append('sourceMessageId must be a non-empty text')
    if problems:
        raise store.ValidationError(f'recordActivity: {"; ".join(problems)}')

    row, created = ProjectActivity.objects.get_or_create(
        source_message_id=source_message_id,
        defaults={
            'project': registry.normalize_project_name(project), 'kind': kind,
            'occurred_at': occurred_at, 'detail': detail,
        },
    )
    return {'deduped': not created, 'id': str(row.id)}


def _occurred_at(value: Any) -> datetime:
    """An ISO 8601 time. One without an offset is read as UTC."""
    try:
        parsed = parse_datetime(value) if isinstance(value, str) else None
    except ValueError:
        parsed = None
    if parsed is None:
        raise store.ValidationError(f'recordActivity: occurredAt must be an ISO 8601 time, not {value!r}')
    return parsed if parsed.tzinfo else parsed.replace(tzinfo=dt_timezone.utc)


def record_activity_command(payload: dict[str, Any], project: str, *, source_message_id: str) -> dict[str, Any]:
    """The `recordActivity` command. `project` is the envelope's. A payload
    that names another one is refused, because its row would be shown on the
    wrong project."""
    named = payload.get('project')
    if named is not None and registry.normalize_project_name(named) != registry.normalize_project_name(project):
        raise store.ValidationError(f'recordActivity: project "{named}" is not the project "{project}" of the stream')
    return record_activity(project, payload.get('kind'), _occurred_at(payload.get('occurredAt')),
                           payload.get('detail'), source_message_id)


def latest_activity(project: str) -> list[ProjectActivity]:
    """The project's latest rows, newest first. The id only keeps the order
    of rows with one time stable."""
    rows = ProjectActivity.objects.filter(project=registry.normalize_project_name(project))
    return list(rows.order_by('-occurred_at', '-id')[:LATEST_ROWS])
