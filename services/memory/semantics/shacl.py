"""SHACL validation of derived statements, as diagnostics (Ontology Profile
REQ-05).

The profile's shapes are validated against every derived statement, parsed
and inferred alike (REQ-09: validation runs on the result of inference). A
violation is reported, never acted on: no file is rejected or altered, its
V6 indexing is untouched, and none of its statements is withheld (PRD §8).

The validator is pySHACL, over rdflib graphs converted from the store's
terms. It runs with no inference of its own (Memory has already
materialized OWL 2 RL) and never follows ``owl:imports``, so it fetches
nothing (REQ-08).
"""

from __future__ import annotations

from dataclasses import dataclass

import rdflib
from pyoxigraph import BlankNode, Literal, NamedNode, Triple

from .vocabulary import SH

_SH = rdflib.Namespace(SH)


@dataclass(frozen=True)
class Result:
    """One validation result: the shape (the node shape a property shape
    belongs to, where the property shape has no name of its own), the focus
    node, and what the result names."""
    shape: object
    focus: object
    severity: NamedNode
    constraint: NamedNode | None
    path: NamedNode | None
    value: object | None
    message: str | None


def _to_rdflib(term, cache):
    found = cache.get(term)
    if found is not None:
        return found
    if isinstance(term, NamedNode):
        out = rdflib.URIRef(term.value)
    elif isinstance(term, BlankNode):
        out = rdflib.BNode(term.value)
    else:
        if term.language:
            out = rdflib.Literal(term.value, lang=term.language)
        else:
            out = rdflib.Literal(term.value, datatype=rdflib.URIRef(term.datatype.value))
    cache[term] = out
    return out


def _from_rdflib(term):
    if isinstance(term, rdflib.URIRef):
        return NamedNode(str(term))
    if isinstance(term, rdflib.BNode):
        return BlankNode(str(term))
    if isinstance(term, rdflib.Literal):
        if term.language:
            return Literal(str(term), language=term.language)
        if term.datatype is not None:
            return Literal(str(term), datatype=NamedNode(str(term.datatype)))
        return Literal(str(term))
    return None


def to_rdflib_graph(triples) -> rdflib.Graph:
    graph, cache = rdflib.Graph(), {}
    for t in triples:
        graph.add((_to_rdflib(t.subject, cache), _to_rdflib(t.predicate, cache), _to_rdflib(t.object, cache)))
    return graph


def validate(shapes: rdflib.Graph, triples) -> list[Result]:
    """Every SHACL result of ``triples`` (pyoxigraph ``Triple``s) against
    ``shapes``."""
    import pyshacl

    data = to_rdflib_graph(triples)
    _conforms, report, _text = pyshacl.validate(
        data, shacl_graph=shapes, inference='none', abort_on_first=False, allow_infos=True, allow_warnings=True,
        advanced=False, js=False, do_owl_imports=False, meta_shacl=False)
    owners = {prop: node for node, prop in shapes.subject_objects(_SH.property)}
    results = []
    for result in report.subjects(rdflib.RDF.type, _SH.ValidationResult):
        def one(p):
            return report.value(result, p)
        shape = one(_SH.sourceShape)
        if isinstance(shape, rdflib.BNode) and shape in owners:
            shape = owners[shape]
        path = one(_SH.resultPath)
        constraint = one(_SH.sourceConstraintComponent)
        message = one(_SH.resultMessage)
        value = one(_SH.value)
        results.append(Result(
            shape=_from_rdflib(shape),
            focus=_from_rdflib(one(_SH.focusNode)),
            severity=_from_rdflib(one(_SH.resultSeverity)) or NamedNode(SH + 'Violation'),
            constraint=_from_rdflib(constraint) if constraint is not None else None,
            path=_from_rdflib(path) if isinstance(path, rdflib.URIRef) else None,
            value=_from_rdflib(value) if value is not None else None,
            message=str(message) if message is not None else None,
        ))
    return results


def triple(s, p, o) -> Triple:
    return Triple(s, p, o)
