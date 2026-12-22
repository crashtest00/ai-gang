"""
Where a definition step item is found — Definition Work Tracking REQ-03.

A step item is a work item whose ``type`` is its step's IRI
(``urn:vertair:ontology:lifecycleStep<N>``). No other work item's type
(``version``, ``task``, ``story``, ``spike``) begins with the namespace those
IRIs share, so every step item is found by a prefix match on it. Core holds
the namespace as a constant and reads no lifecycle to find one (REQ-14), and
the work-item list route has no ``type`` filter, so the match is made on
Core's own tables.
"""

from __future__ import annotations

# Vertair's ontology namespace, the prefix of every step's IRI.
STEP_NAMESPACE = 'urn:vertair:ontology:'

# The audit step's IRI (Shovel Ready Audit Story REQ-01): a work item of this
# type is an audit story. Core recognises it by this constant, beside the
# namespace, and reads no lifecycle to do so.
AUDIT_STEP_IRI = STEP_NAMESPACE + 'lifecycleStep6'


def step_items():
    """Every step item, as a ``WorkItem`` queryset."""
    from workitems.models import WorkItem

    return WorkItem.objects.filter(type__startswith=STEP_NAMESPACE)
