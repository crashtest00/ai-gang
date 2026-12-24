"""The assertion record's logic: entry, promotion and rejection, the
assertion read, and the call record (Assertions REQ-01 – REQ-03, REQ-07,
REQ-12).

Each write runs in one database transaction with the row of the call record
that keeps it, so a call and its result are recorded together or not at all
(REQ-12), and a refused call leaves the assertion record as it was. The
assertion's row is locked for a promotion or a rejection, so two decisions on
one assertion are taken one after the other, and the second is refused with
the state the first left.

Every refusal is a ``Refused``: an HTTP status, a code and a message, and what
it names (the entity, the evidence reference, or the state the assertion is
in).
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Callable, Optional

from django.db import transaction

from ..models import Assertion, AssertionCall, AssertionEntity, AssertionEvidence, AssertionHistory
from . import evidence as ev

OPEN, PROMOTED, REJECTED = 'open', 'promoted', 'rejected'
ENTERED, PROPOSED = 'entered', 'proposed'
IRI_PREFIX = 'urn:vertair:assertion:'

# Refusal codes.
INVALID = 'invalid-request'
UNKNOWN_ENTITY = 'unknown-entity'
EVIDENCE_UNRESOLVED = 'evidence-unresolved'
SOURCE_UNAVAILABLE = 'source-unavailable'
NOT_FOUND = 'not-found'
INVALID_STATE = 'invalid-state'


@dataclass
class Refused(Exception):
    status: int
    code: str
    message: str
    names: dict = field(default_factory=dict)

    def body(self) -> dict:
        return {'error': self.code, 'message': self.message, **self.names}


def iri(assertion_id) -> str:
    return f'{IRI_PREFIX}{assertion_id}'


# --- the read (REQ-01) -----------------------------------------------------------

def _evidence_json(e: AssertionEvidence) -> dict:
    if e.kind == ev.LIBRARY:
        out = {'kind': e.kind, 'artifactId': e.artifact_id, 'sourceUpdatedAt': e.source_updated_at.isoformat(),
               'sourceSha256': e.source_sha256, 'lineStart': e.line_start, 'lineEnd': e.line_end}
    else:
        out = {'kind': e.kind, 'owner': e.owner, 'recordClass': e.record_class, 'recordId': e.record_id,
               'recordField': e.record_field}
    out['digest'] = e.digest
    out['atPromotion'] = None if e.promoted_digest is None else {
        'digest': e.promoted_digest,
        **({'sourceUpdatedAt': e.promoted_source_updated_at.isoformat(), 'sourceSha256': e.promoted_source_sha256}
           if e.kind == ev.LIBRARY else {})}
    return out


def to_json(a: Assertion) -> dict:
    """Every field of the record, whatever the assertion's state."""
    return {
        'id': a.pk,
        'iri': iri(a.pk),
        'text': a.text,
        'about': [e.iri for e in a.entities.order_by('position')],
        'evidence': [_evidence_json(e) for e in a.evidence.order_by('position')],
        'origin': ({'kind': ENTERED, 'actor': a.entered_by} if a.origin == ENTERED
                   else {'kind': PROPOSED, 'run': a.proposal_run}),
        'state': a.state,
        'createdAt': a.created_at.isoformat(),
        'history': [{'at': h.at.isoformat(), 'actor': h.actor, 'from': h.from_state, 'to': h.to_state,
                     'reason': h.reason} for h in a.history.order_by('at', 'pk')],
    }


def read(assertion_id: int) -> dict:
    a = Assertion.objects.filter(pk=assertion_id).first()
    if a is None:
        raise Refused(404, NOT_FOUND, f'no assertion {assertion_id}', {'assertion': assertion_id})
    return to_json(a)


def about(entity: str) -> list[dict]:
    """The assertions about ``entity``, in every state, oldest first."""
    ids = AssertionEntity.objects.filter(iri=entity).values_list('assertion_id', flat=True)
    return [to_json(a) for a in Assertion.objects.filter(pk__in=list(ids)).order_by('pk')]


# --- recording (REQ-01 – REQ-03) ---------------------------------------------------

def _checked(body) -> tuple[str, list[str], list[dict]]:
    if not isinstance(body, dict):
        raise Refused(400, INVALID, 'the request body is a JSON object')
    text, entities, refs = body.get('text'), body.get('about'), body.get('evidence')
    if not isinstance(text, str) or not text.strip():
        raise Refused(400, INVALID, 'text: the claim\'s text is a non-empty string')
    if not isinstance(entities, list) or not entities or not all(isinstance(e, str) and e for e in entities):
        raise Refused(400, INVALID, 'about: one or more entity IRIs')
    if len(set(entities)) != len(entities):
        raise Refused(400, INVALID, 'about: each entity once')
    if not isinstance(refs, list) or not refs:
        raise Refused(400, INVALID, 'evidence: one or more evidence references')
    parsed = []
    for n, raw in enumerate(refs):
        try:
            parsed.append(ev.parse(raw))
        except ev.Unresolved as err:
            raise Refused(422, EVIDENCE_UNRESOLVED, f'evidence[{n}]: {err}', {'reference': raw, 'index': n}) \
                from None
    return text, entities, parsed


def _resolved(n: int, raw, reference: dict) -> ev.Location:
    try:
        return ev.resolve(reference)
    except ev.Unresolved as err:
        raise Refused(422, EVIDENCE_UNRESOLVED, f'evidence[{n}]: {err}', {'reference': raw, 'index': n}) from None
    except ev.Unavailable as err:
        raise Refused(503, SOURCE_UNAVAILABLE, f'evidence[{n}]: its source could not be read: {err}',
                      {'reference': raw, 'index': n}) from None


def record(body, *, exists: Callable[[str], bool], actor: Optional[str] = None,
           proposal_run: Optional[str] = None) -> Assertion:
    """Record an ``open`` assertion from ``body`` (``text``, ``about``,
    ``evidence``): entered by ``actor``, or proposed by ``proposal_run``.
    ``exists`` says whether the semantic layer holds an entity. Refuses,
    naming it, an entity the layer does not hold and an evidence reference
    whose location does not exist (REQ-02, REQ-03). Runs inside the caller's
    transaction."""
    text, entities, refs = _checked(body)
    for entity in entities:
        if not exists(entity):
            raise Refused(422, UNKNOWN_ENTITY, f'the semantic layer holds no entity {entity}', {'entity': entity})
    locations = [_resolved(n, body['evidence'][n], r) for n, r in enumerate(refs)]
    a = Assertion.objects.create(text=text, origin=ENTERED if proposal_run is None else PROPOSED,
                                 entered_by=actor if proposal_run is None else None, proposal_run=proposal_run)
    for n, entity in enumerate(entities):
        AssertionEntity.objects.create(assertion=a, position=n, iri=entity)
    for n, (r, location) in enumerate(zip(refs, locations)):
        if r['kind'] == ev.LIBRARY:
            AssertionEvidence.objects.create(
                assertion=a, position=n, kind=ev.LIBRARY, artifact_id=r['artifactId'],
                source_updated_at=location.source_updated_at, source_sha256=location.source_sha256,
                line_start=r['lineStart'], line_end=r['lineEnd'], digest=location.digest)
        else:
            AssertionEvidence.objects.create(
                assertion=a, position=n, kind=ev.RECORD, owner=r['owner'], record_class=r['recordClass'],
                record_id=r['recordId'], record_field=r['recordField'], digest=location.digest)
    return a


def reference_of(e: AssertionEvidence) -> dict:
    """A stored evidence reference in the form ``evidence.resolve`` reads."""
    if e.kind == ev.LIBRARY:
        return {'kind': ev.LIBRARY, 'artifactId': e.artifact_id, 'lineStart': e.line_start, 'lineEnd': e.line_end}
    return {'kind': ev.RECORD, 'owner': e.owner, 'recordClass': e.record_class, 'recordId': e.record_id,
            'recordField': e.record_field}


# --- deciding (REQ-07) -------------------------------------------------------------

def _open_for_decision(assertion_id: int, decision: str) -> Assertion:
    a = Assertion.objects.select_for_update().filter(pk=assertion_id).first()
    if a is None:
        raise Refused(404, NOT_FOUND, f'no assertion {assertion_id}', {'assertion': assertion_id})
    if a.state != OPEN:
        raise Refused(409, INVALID_STATE, f'assertion {assertion_id} is {a.state}; only an open assertion can be '
                      f'{decision}', {'assertion': assertion_id, 'state': a.state})
    return a


def promote(assertion_id: int, actor: str) -> Assertion:
    """Move an ``open`` assertion to ``promoted``, recording the promoter,
    the time and each evidence reference's digest recomputed now. Refuses,
    naming the reference, when a location no longer exists."""
    a = _open_for_decision(assertion_id, 'promoted')
    pieces = list(a.evidence.order_by('position'))
    locations = [_resolved(e.position, _evidence_json(e), reference_of(e)) for e in pieces]
    for e, location in zip(pieces, locations):
        e.promoted_digest = location.digest
        e.promoted_source_updated_at = location.source_updated_at
        e.promoted_source_sha256 = location.source_sha256
        e.save(update_fields=['promoted_digest', 'promoted_source_updated_at', 'promoted_source_sha256'])
    AssertionHistory.objects.create(assertion=a, actor=actor, from_state=OPEN, to_state=PROMOTED)
    a.state = PROMOTED
    a.save(update_fields=['state'])
    return a


def reject(assertion_id: int, actor: str, reason: Optional[str]) -> Assertion:
    a = _open_for_decision(assertion_id, 'rejected')
    AssertionHistory.objects.create(assertion=a, actor=actor, from_state=OPEN, to_state=REJECTED, reason=reason)
    a.state = REJECTED
    a.save(update_fields=['state'])
    return a


# --- the call record (REQ-12) ----------------------------------------------------------

def call(operation: str, actor: str, request, act: Callable[[], Assertion], *, created: bool = False):
    """Run ``act`` and record the call with its result, in one transaction.
    Returns ``(status, body, call id)``; a refusal is a result too."""
    with transaction.atomic():
        try:
            with transaction.atomic():
                a = act()
        except Refused as refused:
            status, body, a = refused.status, refused.body(), None
            assertion_ref = refused.names.get('assertion')
            if assertion_ref is not None:
                a = Assertion.objects.filter(pk=assertion_ref).first()
            refusal = refused.code
        else:
            status, body, refusal = (201 if created else 200), to_json(a), None
        entry = AssertionCall.objects.create(operation=operation, actor=actor, assertion=a, request=request,
                                             status=status, response=body, refusal=refusal)
    return status, body, entry.pk


def call_json(entry: AssertionCall) -> dict:
    return {'call': entry.pk, 'recordedAt': entry.created_at.isoformat(), 'operation': entry.operation,
            'actor': entry.actor, 'assertion': entry.assertion_id, 'request': entry.request,
            'status': entry.status, 'response': entry.response, 'refusal': entry.refusal}
