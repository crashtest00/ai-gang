"""Proposal — strategy/v7.1/features/assertions.md REQ-04, REQ-06 and REQ-05's
Memory half: a person asks, through Core, for candidate assertions over named
sources; ``memory-proposer``'s model answers; Memory keeps a candidate as an
``open`` assertion of origin ``proposed`` only when it has found every
quote where it is cited and every entity it is about.

    client.py      the HTTP client for memory-proposer: its status reporter
                   and its runtime
    sources.py     the named sources, their text and the entities derived
                   from them
    candidates.py  the mechanical check of each candidate, and the reasons a
                   dropped one is given
    run.py         one request, from the relayed call to its record
    routes.py      the routes memory-semantics serves

The run record is ``semantics.models.ProposalRun``.

Values recorded at build (the specification leaves each to the build):

    proposer address   MEMORY_PROPOSER_URL (the runtime) and
                       MEMORY_PROPOSER_STATUS_URL (the reporter); compose
                       sets them to memory-proposer's ports 9400 and 9401
    proposer timeout   MEMORY_PROPOSER_TIMEOUT_SECONDS, default 3000: above
                       gate G0's 1,781.5 s run over the two fixture
                       documents, below Core's relay and gunicorn timeout of
                       3,600 s
    availability read  GET /proposal-availability, not relayed
    run record read    GET /proposals/<run id>, not relayed
    call               POST /proposals, relayed; 201 with the run record
                       when the run ran (kept and dropped candidates)
    refusals           a JSON body {"error": <code>, "message", ..., "run"}:
                       invalid-request 400, invalid-source 422 (names
                       ``source``), source-unavailable 503,
                       proposal-unavailable 503 (names ``reason``,
                       ``capacity``, ``detail``), proposal-failed 502; each
                       with the id of its run record
    unavailable reasons the reporter's insufficient-capacity and
                       model-failed, and, from this client, loading (the
                       model is still loading) and proposer-unreachable (the
                       reporter does not answer)
    decoding           the reporter's own, from proposer/decoding.json
                       (temperature 0, seed 1207)
"""

from .routes import ROUTES

__all__ = ['ROUTES']
