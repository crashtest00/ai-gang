"""The record graph — strategy/v7.1/features/record-graph.md: Core's work items,
comments, delivery artifacts and A2A Tasks, and Memory's session manifests,
as entities and relations in the semantic layer.

    names.py     the IRIs records are named by and the terms written
    follow.py    the owners' changed-since reads, their cursors and the mirror
                 of what they returned; deletion; the lag (REQ-01, REQ-09, REQ-10)
    events.py    the consumer of Core's event streams, and the session
                 listing's interval (REQ-09, REQ-10)
    derive.py    the record source: what each record derives (REQ-02, REQ-03,
                 REQ-05, REQ-08)
    resolve.py   what resolves across records: ``aig:implements`` against the
                 documents currently derived, and the session relations
                 (REQ-04, REQ-06)

``register`` adds the source and the resolver to a registry; ``FOLLOWER`` is
the one mirror the production registry, ``run_semantics``'s consumer thread
and ``rebuild_semantics`` share.

Values recorded at build (the specification leaves each to the build):

    follow           Core's four enumerations by event (the stream
                     ``vertair:workitems:<project>:events`` under the group
                     ``memory-semantics-records``), the session listing every
                     MEMORY_INDEX_ARCHIVE_FOLLOW_SECONDS (5 seconds, V6's);
                     each from the cursor kept in ``semantics_record_cursor``
    freshness bound  declared provisionally as 30 seconds from an owner
                     committing a change to its statements answering a
                     query: one event read (at most 1 second), one catch-up,
                     the derivation loop's interval (5 seconds) and one
                     step, with room for a session listing's interval. To be
                     measured on a deployment (the live campaign) and
                     recorded in REQ-09
    lag check        an owner is asked what it holds beyond the mirror at most
                     every MEMORY_SEMANTICS_RECORD_LAG_CHECK_SECONDS (2 seconds)
    commit prefix    a manifest's abbreviated hash matches a commit when it is
                     a non-empty prefix of the commit's lower-cased hash
"""

from .derive import RecordSource
from .follow import RecordFollower
from .resolve import RecordResolver

FOLLOWER = RecordFollower()


def register(registry, follower: RecordFollower = FOLLOWER) -> None:
    """Register the record graph's source and resolver on ``registry``,
    reading the records ``follower`` mirrors. A registry that already holds
    them is left as it is."""
    if any(source.name == RecordSource.name for source in registry.sources):
        return
    registry.register_source(RecordSource(follower))
    registry.register_resolver(RecordResolver())
