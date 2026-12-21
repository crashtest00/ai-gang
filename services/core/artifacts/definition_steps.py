"""
Where a definition step item is found — Definition Work Tracking REQ-03.

A step item is a work item whose ``type`` is its step's IRI
(``urn:aigang:ontology:lifecycleStep<N>``). No other work item's type
(``version``, ``task``, ``story``, ``spike``) begins with the namespace those
IRIs share, so every step item is found by a prefix match on it. Core holds
the namespace as a constant and reads no lifecycle to find one (REQ-14), and
the work-item list route has no ``type`` filter, so the match is made on
Core's own tables.
"""

from __future__ import annotations

# AI Gang's ontology namespace, the prefix of every step's IRI.
STEP_NAMESPACE = 'urn:aigang:ontology:'


def is_step_type(work_item_type: str | None) -> bool:
    return bool(work_item_type) and work_item_type.startswith(STEP_NAMESPACE)


def step_items():
    """Every step item, as a ``WorkItem`` queryset."""
    from workitems.models import WorkItem

    return WorkItem.objects.filter(type__startswith=STEP_NAMESPACE)
