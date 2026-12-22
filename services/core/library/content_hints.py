"""
Content hints — Definition Work Tracking REQ-13.

When the library API's status read returns a document whose recorded status
is Draft, WIP or Ready for Audit, it also returns the status the document's
content suggests. The hint is computed on that read from the file, the
lifecycle's required sections and Core's work items, and never stored: it has
no field on the record or in its history, and the status is never changed on
account of it (I-5).

==================  ======================================================
Found               Suggested status
==================  ======================================================
A required section  Draft
missing or empty
Every section       WIP
filled and an open
decision, an open
person's task, or a
linked spike not
done
Neither             Ready for Audit
==================  ======================================================

A required section is a heading, at any level, whose text without its number
and surrounding whitespace equals a required section name (the lifecycle's
``requiredSections`` for the step that produces the document's type). It is
missing when no such heading exists, and empty when the text from it to the
next heading of the same or a higher level holds nothing but whitespace and
``Question key:`` marker lines. An open decision or person's task is any work
item with a User Assignee and an artifact link to the document whose status is
not ``done``, ``cancelled`` or ``failed``. A linked spike is a document the
document cites that a work item of type ``spike`` links, and it is not
Reported while that work item is not ``done`` (§7, Decision 5).

``content_hint`` returns ``None`` when there is nothing to show (the status
is not one of the three, or the suggestion equals it), a dict with
``available`` true, ``suggestedStatus``, ``message`` and ``reasons`` when the
suggestion differs, and a dict with ``available`` false and a ``reason`` when
Memory or the file could not be read.
"""

from __future__ import annotations

import re

from artifacts.models import Artifact
from workitems.models import WorkItem

from . import documents, memory_reads

HINTED_STATUSES = ('Draft', 'WIP', 'Ready for Audit')
CLOSED_WORK_STATUSES = ('done', 'cancelled', 'failed')
SPIKE_TYPE = 'spike'

_HEADING = re.compile(r'^(#{1,6})[ \t]+(.*?)[ \t]*#*[ \t]*$')
_NUMBER = re.compile(r'^(?:\d+(?:\.\d+)*\.?|[A-Z]\.)[ \t]+')
_FENCE = re.compile(r'^[ \t]{0,3}(```|~~~)')
_MARKER = re.compile(r'^[ \t]*Question key:')


def required_sections(steps: list[dict], document_type: str | None) -> list[str]:
    """The required sections of every step whose ``produces`` names the
    document's type, in the lifecycle's order."""
    names: list[str] = []
    for step in sorted(steps, key=lambda s: s.get('order', 0)):
        if document_type in (step.get('produces') or []):
            names.extend(n for n in step.get('requiredSections') or [] if n not in names)
    return names


def _headings(lines: list[str]) -> list[tuple[int, int, str]]:
    """(line index, level, text without its number) of each heading outside a
    fenced code block."""
    found = []
    fence = None
    for index, line in enumerate(lines):
        opening = _FENCE.match(line)
        if opening:
            if fence is None:
                fence = opening.group(1)
            elif opening.group(1) == fence:
                fence = None
            continue
        if fence is not None:
            continue
        match = _HEADING.match(line)
        if match:
            found.append((index, len(match.group(1)), _NUMBER.sub('', match.group(2).strip(), count=1).strip()))
    return found


def section_problems(text: str, names: list[str]) -> list[dict]:
    """One ``{'section', 'problem'}`` per required section that is missing or
    empty, in the order the lifecycle names them."""
    lines = text.splitlines()
    headings = _headings(lines)
    problems = []
    for name in names:
        candidates = [h for h in headings if h[2] == name]
        if not candidates:
            problems.append({'section': name, 'problem': 'missing'})
            continue
        # A section counts as filled when any heading of that name is filled.
        if not any(_filled(lines, headings, h) for h in candidates):
            problems.append({'section': name, 'problem': 'empty'})
    return problems


def _filled(lines: list[str], headings: list[tuple[int, int, str]], heading: tuple[int, int, str]) -> bool:
    start, level, _name = heading
    end = next((h[0] for h in headings if h[0] > start and h[1] <= level), len(lines))
    return any(line.strip() and not _MARKER.match(line) for line in lines[start + 1:end])


def open_person_work(artifact_id) -> list[WorkItem]:
    """Work items with a User Assignee and an artifact link to the document
    that are not ``done``, ``cancelled`` or ``failed``."""
    return list(WorkItem.objects.filter(assignee_user__isnull=False, artifact_links__artifact_id=artifact_id)
                .exclude(status__in=CLOSED_WORK_STATUSES).distinct().order_by('created_at', 'id'))


def open_spikes(cited_ids: set[str]) -> list[WorkItem]:
    """The ``spike`` work items that link a cited document and are not
    ``done``."""
    if not cited_ids:
        return []
    return list(WorkItem.objects.filter(type=SPIKE_TYPE, artifact_links__artifact_id__in=cited_ids)
                .exclude(status='done').distinct().order_by('created_at', 'id'))


def _unavailable(reason: str) -> dict:
    return {'available': False, 'reason': reason}


def content_hint(artifact: Artifact) -> dict | None:
    """The hint for one document, or ``None`` when there is none to show."""
    if artifact.status not in HINTED_STATUSES:
        return None
    try:
        steps = memory_reads.lifecycle_steps()
    except memory_reads.MemoryUnavailable as err:
        return _unavailable(f'the content suggestion is unavailable: {err.reason}')
    names = required_sections(steps, artifact.document_type_id)

    reasons: list[dict] = []
    if names:
        try:
            content = documents.read_bytes(documents.resolve(str(artifact.pk)))
        except documents.DocumentError as err:
            return _unavailable(f'the content suggestion is unavailable: {err.body.get("error")}')
        if content is None:
            return _unavailable('the content suggestion is unavailable: the document file is missing')
        for problem in section_problems(content.decode('utf-8', errors='replace'), names):
            reasons.append({'kind': f'section-{problem["problem"]}', 'section': problem['section']})
    if reasons:
        suggested = 'Draft'
    else:
        for item in open_person_work(artifact.pk):
            reasons.append({'kind': 'open-work', 'workItemId': str(item.pk), 'type': item.type,
                            'status': item.status})
        try:
            cited = memory_reads.cited_document_ids(artifact.pk)
        except memory_reads.MemoryUnavailable as err:
            return _unavailable(f'the content suggestion is unavailable: {err.reason}')
        for item in open_spikes(cited):
            reasons.append({'kind': 'spike-not-reported', 'workItemId': str(item.pk), 'status': item.status})
        suggested = 'WIP' if reasons else 'Ready for Audit'

    if suggested == artifact.status:
        return None
    return {'available': True, 'suggestedStatus': suggested, 'reasons': reasons,
            'message': f'{suggested} suggested: ' + '; '.join(_describe(r) for r in reasons or [{'kind': 'none'}])}


def _describe(reason: dict) -> str:
    kind = reason['kind']
    if kind == 'section-missing':
        return f'section {reason["section"]} is missing'
    if kind == 'section-empty':
        return f'section {reason["section"]} is empty'
    if kind == 'open-work':
        return f'work item {reason["workItemId"]} ({reason["type"]}, {reason["status"]}) is open on it'
    if kind == 'spike-not-reported':
        return f'spike work item {reason["workItemId"]} ({reason["status"]}) is not Reported'
    return 'every required section is filled and nothing is open'
