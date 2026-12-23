"""Assertions — strategy/v7.1/features/assertions.md: claims that are not
derived facts, each with its evidence, entered by a person or proposed when a
person asks, and made an organizational fact only by a person's promotion.

    evidence.py  evidence references, their locations and the one digest
                 function (REQ-02, REQ-07, REQ-09)
    record.py    the assertion record's logic: entry, promotion, rejection,
                 the assertion read and the call record (REQ-01 – REQ-03,
                 REQ-07, REQ-12)
    source.py    the record as a source of the store: each open or promoted
                 assertion's node, with its category, and the evidence
                 comparison (REQ-08, REQ-09, REQ-11)
    routes.py    the HTTP routes memory-semantics serves (REQ-01, REQ-03,
                 REQ-07, REQ-14)

The record itself is ``semantics.models``' ``Assertion``, ``AssertionEntity``,
``AssertionEvidence``, ``AssertionHistory`` and ``AssertionCall``. It is
authoritative: a rebuild of the store reads it and never writes it.

Values recorded at build (the specification leaves each to the build):

    relay secret   the setting ASSERTION_RELAY_SECRET, which derive-env.sh
                   copies from the platform .env's variable of the same name.
                   Core sends it in ``X-Assertion-Relay-Secret``; an unset or
                   empty setting refuses every relayed call. Compared in
                   constant time (``hmac.compare_digest``), before any other
                   check (build brief I-62)
    actor          the person Core authenticated, in ``X-Assertion-Actor``
    refusals       a JSON body ``{"error": <code>, "message", ...}``:
                   relay-required 403, actor-required 400, invalid-request
                   400, unknown-entity 422 (names ``entity``),
                   evidence-unresolved 422 (names ``reference`` and
                   ``index``), source-unavailable 503, not-found 404,
                   invalid-state 409 (names ``state``)
    digest         SHA-256, hex, of the evidence's lines in UTF-8, each
                   ending in a line feed (build brief I-08)
    IRIs           urn:vertair:assertion:<id>; its evidence nodes
                   urn:vertair:assertion:<id>:evidence:<n>
"""

from .source import AssertionSource


def register(registry) -> None:
    """Register the assertion record as a source on ``registry``. A
    registry that already holds it is left as it is."""
    if any(source.name == AssertionSource.name for source in registry.sources):
        return
    registry.register_source(AssertionSource())
