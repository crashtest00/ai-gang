"""The assertion record as a source of the store: each ``open`` and
``promoted`` assertion's node, rebuilt from the record (Assertions REQ-08,
REQ-09, REQ-11).

Keyed by assertion id, the source is one of the driver's sources with the
``claim`` layer (``semantics.driver``): its graphs carry the category their
node states, and they are never a premise of inference, read by a resolver or
validated (REQ-10). A ``rejected`` assertion has no key, so its node is
removed and it is written nowhere (REQ-08).

**The node.** ``urn:vertair:assertion:<id>`` is ``rdf:type aig:Claim``, states
``aig:category`` (``aig:Assertion`` or ``aig:PromotedFact``), its text as
``aig:claimText``, ``aig:about`` each entity, and ``aig:evidence`` each
evidence reference as a source-reference node
(``urn:vertair:assertion:<id>:evidence:<n>``) carrying the reference's form and
``aig:evidenceDigest``; a promoted fact also ``aig:promotedBy`` and
``aig:promotedAt``. All of it is one named graph, whose source reference is
the assertion record (``memory``, ``assertion``, the id, ``record``), so the
category on the node and in the graph's metadata are the same.

**Evidence changed (REQ-09).** A promoted fact's stamp includes the stamp of
each source its evidence cites: the extraction record of a library file, or
the record mirror's stamp of a record. When that source is derived again, its
stamp changes, so the fact is derived again in the same step and its evidence
compared: a piece has changed when its location no longer exists, or its
digest differs from the one recorded at promotion. Each changed piece is
named by ``aig:evidenceChanged`` on the node, and the fact carries an
``evidence-changed`` warning that the documented ``check`` query reports.
When the text returns, the next derivation writes neither. The fact keeps its
category, text and promoter whatever its evidence does.
"""

from __future__ import annotations

from typing import Optional

from pyoxigraph import Literal, NamedNode

from extraction.models import ExtractionRecord

from ..derivation import Derivation, Diagnostic, Poll, SourceReference, Statement, record_reference
from ..models import Assertion, AssertionEvidence, RecordMirror
from ..vocabulary import (ABOUT, ARTIFACT_ID, ASSERTION, CATEGORY, CLAIM, CLAIM_TEXT, CORE_RECORD, EVIDENCE,
                          EVIDENCE_CHANGED, EVIDENCE_DIGEST, LINE_END, LINE_START, PROMOTED_AT, PROMOTED_BY,
                          PROMOTED_FACT, RDF_TYPE, RECORD_CLASS, RECORD_FIELD, RECORD_ID, SH_WARNING,
                          SOURCE_OWNER, SOURCE_REFERENCE_CLASS, SOURCE_SHA256, SOURCE_UPDATED_AT, XSD_DATETIME,
                          XSD_INTEGER)
from . import evidence as ev
from .record import OPEN, PROMOTED, iri, reference_of

EVIDENCE_CHANGED_CODE = 'evidence-changed'


def _evidence_node(assertion_id, position) -> NamedNode:
    return NamedNode(f'{iri(assertion_id)}:evidence:{position}')


class AssertionSource:
    name = 'assertions'
    layer = 'claim'      # semantics.driver.CLAIM

    def poll(self) -> Poll:
        rows = list(Assertion.objects.filter(state__in=(OPEN, PROMOTED)).values_list('pk', 'state'))
        promoted = [pk for pk, state in rows if state == PROMOTED]
        cited = {}
        if promoted:
            for e in AssertionEvidence.objects.filter(assertion_id__in=promoted).order_by('assertion_id', 'position'):
                cited.setdefault(e.assertion_id, []).append(e)
        artifacts = {e.artifact_id for pieces in cited.values() for e in pieces if e.kind == ev.LIBRARY}
        extraction = {str(a): f'{u.isoformat()}|{s or ""}|{o}' for a, u, s, o in ExtractionRecord.objects.filter(
            artifact_id__in=list(artifacts)).values_list('artifact_id', 'source_updated_at', 'source_sha256',
                                                         'outcome')} if artifacts else {}
        records = {(e.record_class, e.record_id) for pieces in cited.values() for e in pieces if e.kind == ev.RECORD}
        mirror = {}
        for record_class, record_id in records:
            mirror[(record_class, record_id)] = RecordMirror.objects.filter(
                kind=record_class, key=record_id).values_list('stamp', flat=True).first() or ''
        stamps = {}
        for pk, state in rows:
            inputs = [extraction.get(e.artifact_id, '-') if e.kind == ev.LIBRARY
                      else mirror.get((e.record_class, e.record_id), '-') for e in cited.get(pk, [])]
            stamps[str(pk)] = '|'.join([state, *inputs])
        return Poll(stamps, complete=True)

    def derive(self, key: str, profile) -> Optional[Derivation]:
        a = Assertion.objects.filter(pk=int(key)).first()
        if a is None or a.state not in (OPEN, PROMOTED):
            return None
        node = NamedNode(iri(a.pk))
        ref = record_reference('memory', 'assertion', str(a.pk), 'record')
        out = Derivation()

        def state(s, p, o):
            out.statements.append(Statement(s, p, o, ref))

        promoted = a.state == PROMOTED
        state(node, RDF_TYPE, CLAIM)
        state(node, CATEGORY, PROMOTED_FACT if promoted else ASSERTION)
        state(node, CLAIM_TEXT, Literal(a.text))
        for entity in a.entities.order_by('position'):
            state(node, ABOUT, NamedNode(entity.iri))
        changed = []
        for e in a.evidence.order_by('position'):
            evidence = _evidence_node(a.pk, e.position)
            state(node, EVIDENCE, evidence)
            for p, o in _reference_terms(e, promoted):
                state(evidence, p, o)
            if promoted and _changed(e):
                changed.append(e)
                state(node, EVIDENCE_CHANGED, evidence)
        if promoted:
            decision = a.history.filter(to_state=PROMOTED).order_by('at', 'pk').first()
            state(node, PROMOTED_BY, Literal(decision.actor))
            state(node, PROMOTED_AT, Literal(decision.at.isoformat(), datatype=XSD_DATETIME))
        if changed:
            names = '; '.join(_describe(e) for e in changed)
            out.diagnostics.append(Diagnostic(
                code=EVIDENCE_CHANGED_CODE, level=SH_WARNING, about=node,
                message=f'The evidence of promoted fact {iri(a.pk)} has changed since its promotion: {names}. '
                        'The fact stays promoted; a person reviews it.',
                sources=(ref, *(_source_reference(e) for e in changed))))
        return out


def _reference_terms(e: AssertionEvidence, promoted: bool) -> list:
    """The evidence node's terms: the reference as entered, or, for a
    promoted fact, as it stood at promotion."""
    terms = [(RDF_TYPE, SOURCE_REFERENCE_CLASS),
             (EVIDENCE_DIGEST, Literal(e.promoted_digest if promoted else e.digest))]
    if e.kind == ev.LIBRARY:
        updated = e.promoted_source_updated_at if promoted else e.source_updated_at
        sha = e.promoted_source_sha256 if promoted else e.source_sha256
        terms += [(ARTIFACT_ID, Literal(e.artifact_id)),
                  (SOURCE_UPDATED_AT, Literal(updated.isoformat(), datatype=XSD_DATETIME)),
                  (LINE_START, Literal(str(e.line_start), datatype=XSD_INTEGER)),
                  (LINE_END, Literal(str(e.line_end), datatype=XSD_INTEGER))]
        if sha:
            terms.append((SOURCE_SHA256, Literal(sha)))
    else:
        terms += [(SOURCE_OWNER, Literal(e.owner)), (RECORD_CLASS, Literal(e.record_class)),
                  (RECORD_ID, Literal(e.record_id)), (RECORD_FIELD, Literal(e.record_field)),
                  (CORE_RECORD, Literal(f'{e.owner}:{e.record_class}:{e.record_id}#{e.record_field}'))]
    return terms


def _changed(e: AssertionEvidence) -> bool:
    """The comparison (REQ-09), with the digest function entry and promotion
    use. A source that cannot be read raises, so the derivation fails and the
    lag reports it, rather than marking the evidence changed."""
    try:
        location = ev.resolve(reference_of(e))
    except ev.Unresolved:
        return True
    except ev.Unavailable as err:
        raise RuntimeError(f'evidence {_describe(e)} could not be compared: {err}') from None
    return location.digest != e.promoted_digest


def _describe(e: AssertionEvidence) -> str:
    if e.kind == ev.LIBRARY:
        return f'artifact {e.artifact_id} lines {e.line_start}-{e.line_end}'
    return f'{e.owner}:{e.record_class}:{e.record_id}#{e.record_field}'


def _source_reference(e: AssertionEvidence) -> SourceReference:
    if e.kind == ev.LIBRARY:
        return SourceReference(e.artifact_id, e.promoted_source_updated_at, e.promoted_source_sha256,
                               e.line_start, e.line_end)
    return record_reference(e.owner, e.record_class, e.record_id, e.record_field)
