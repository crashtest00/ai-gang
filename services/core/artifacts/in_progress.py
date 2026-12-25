"""
In Progress, set when a build brief is registered — Definition Work Tracking
REQ-14.

A build brief is a document typed Build Brief that is an artifact link of a
step item (REQ-03). The other artifacts that step item links are the
specifications the brief covers (§7, Decision 2), read from Core's own
work-item records: Core reads no lifecycle, asks Memory nothing and parses no
file. Each covered Feature Specification is set to In Progress with actor
``platform:core``, through ``apply_metadata`` as Core's own caller class:

- typed Feature Specification, status unset, Draft, WIP, Ready for Audit or
  Audited: set In Progress;
- typed Feature Specification already In Progress or Delivered, or named by a
  supersession link as superseded: left as it is;
- any other type, or untyped (the brief itself included): not a covered
  specification, ignored.

Two entry points run the same rule. ``trigger`` runs on each registration or
announcement of a document (``artifacts.registration``, ``library.announce``)
and never raises, so a failed trigger cannot fail the registration it rode on.
``reconcile_pass`` runs on every pass of ``manage.py library_reconcile``, at
least every 30 minutes, so a link added after the brief was registered is
picked up without a new event. Both are idempotent: a specification already
In Progress is left alone and records no history row. A step item that links a
brief and no Feature Specification sets nothing and writes one line naming the
brief and the step item to Core's log, on each pass.
"""

from __future__ import annotations

import logging
from dataclasses import dataclass

from django.db import transaction

from .definition_steps import step_items
from .models import CALLER_CORE, Artifact, MetadataRefused, apply_metadata

logger = logging.getLogger(__name__)

# Definition Work Tracking REQ-11: Core's own settings are recorded as this.
ACTOR = 'platform:core'

BRIEF_TYPE = 'Build Brief'
SPECIFICATION_TYPE = 'Feature Specification'
IN_PROGRESS = 'In Progress'
# Statuses a brief's coverage leaves as they are (REQ-14's second row).
LEFT_AS_IT_IS = frozenset({IN_PROGRESS, 'Delivered'})


@dataclass
class PassResult:
    briefs: int = 0      # (step item, brief) pairs examined
    set: int = 0         # specifications set to In Progress
    empty: int = 0       # briefs whose step item links no Feature Specification


def _set_in_progress(specification_id) -> bool:
    """Classify one linked Feature Specification and set it if REQ-14 says
    so. The classification is made under the row's lock, so a status set
    between the read and the write is not overwritten, and a specification
    retyped in between is left as it is."""
    with transaction.atomic():
        spec = Artifact.objects.select_for_update(of=('self',)).get(pk=specification_id)
        if (spec.document_type_id != SPECIFICATION_TYPE or spec.status in LEFT_AS_IT_IS
                or spec.superseded_by_links.exists()):
            return False
        try:
            return apply_metadata(spec.pk, actor=ACTOR, caller=CALLER_CORE, status=IN_PROGRESS)
        except MetadataRefused:
            logger.exception('In Progress: %s was refused for %s', IN_PROGRESS, spec.pk)
            return False


def _cover(step_item, brief: Artifact, result: PassResult) -> None:
    """One brief on one step item: set the Feature Specifications that step
    item links, or write REQ-14's line when it links none."""
    result.briefs += 1
    linked = [link.artifact for link in step_item.artifact_links.select_related('artifact').order_by('position')
              if link.artifact_id != brief.pk]
    specifications = [a for a in linked if a.document_type_id == SPECIFICATION_TYPE]
    if not specifications:
        result.empty += 1
        logger.info('In Progress: build brief %s, linked by step item %s, links no Feature Specification; '
                    'nothing set', brief.pk, step_item.pk)
        return
    for spec in specifications:
        if _set_in_progress(spec.pk):
            result.set += 1


def _briefs_of(item) -> list[Artifact]:
    return [link.artifact for link in item.artifact_links.select_related('artifact').order_by('position')
            if link.artifact.document_type_id == BRIEF_TYPE]


def apply_for_brief(brief: Artifact) -> PassResult:
    """REQ-14 for one registered document: when it is typed Build Brief,
    every step item that links it covers its specifications."""
    result = PassResult()
    if brief.document_type_id != BRIEF_TYPE:
        return result
    for item in step_items().filter(artifact_links__artifact_id=brief.pk).distinct().order_by('created_at', 'id'):
        _cover(item, brief, result)
    return result


def trigger(artifact: Artifact) -> None:
    """The registration trigger: ``apply_for_brief`` that cannot fail the
    transaction it runs in (a failure is logged and the next pass repeats
    it)."""
    try:
        with transaction.atomic():
            apply_for_brief(artifact)
    except Exception:  # noqa: BLE001 — the periodic pass is the level-triggered backstop
        logger.exception('In Progress: the registration trigger failed for %s; the next pass repeats it',
                         artifact.pk)


def reconcile_pass() -> PassResult:
    """The periodic pass: every step item that links a document typed Build
    Brief, once per brief."""
    result = PassResult()
    items = (step_items().filter(artifact_links__artifact__document_type_id=BRIEF_TYPE)
             .distinct().order_by('created_at', 'id'))
    for item in items:
        for brief in _briefs_of(item):
            try:
                _cover(item, brief, result)
            except Exception:  # noqa: BLE001 — one brief's failure must not stop the pass
                logger.exception('In Progress: build brief %s on step item %s failed; the pass goes on',
                                 brief.pk, item.pk)
    return result
