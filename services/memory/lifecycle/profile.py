"""memory-api's vocabulary route (Ontology View REQ-02).

``GET /profile`` returns the classes and typed properties of the built-in
profile that ``GET /lifecycle`` already loads, as plain data. Each class has
its IRI, label, comment and ``rdfs:subClassOf`` parents. Each property has
its IRI, kind, label, comment, ``rdfs:subPropertyOf`` parents, and its
``rdfs:domain`` and ``rdfs:range`` IRIs (empty lists when none is declared).
Every list is sorted by IRI, so the same profile gives byte-identical answers.

Only named terms are listed: a blank node (an OWL restriction, say) is not a
class of the vocabulary and is never a parent, domain or range here. A
missing label or comment is ``null``. There is no route that writes the
profile: any method but GET is refused with 405. As for ``GET /lifecycle``,
the answer comes from the loaded profile alone, needs no database and no
Core, and every read is logged to the container log.
"""

import json

from django.http import HttpResponse
from django.views.decorators.http import require_http_methods
from pyoxigraph import NamedNode

from archive.views import logged
from semantics import vocabulary as v

from . import views

_LABEL = NamedNode(v.RDFS + 'label')
_COMMENT = NamedNode(v.RDFS + 'comment')
_SUBCLASS = NamedNode(v.RDFS + 'subClassOf')
_SUBPROPERTY = NamedNode(v.RDFS + 'subPropertyOf')
_DOMAIN = NamedNode(v.RDFS + 'domain')
_RANGE = NamedNode(v.RDFS + 'range')
_CLASS = NamedNode(v.OWL + 'Class')
# Listed in the order a subject with several types takes its kind from.
_KINDS = (
    (NamedNode(v.OWL + 'ObjectProperty'), 'object'),
    (NamedNode(v.OWL + 'DatatypeProperty'), 'datatype'),
    (NamedNode(v.RDF + 'Property'), 'property'),
)


def read(triples) -> dict:
    """The classes and typed properties of a loaded profile's triples."""
    by_subject: dict = {}
    for t in triples:
        if isinstance(t.subject, NamedNode):
            by_subject.setdefault(t.subject, []).append(t)

    def objects(node, predicate):
        return [t.object for t in by_subject[node] if t.predicate == predicate]

    def iris(node, predicate):
        return sorted({o.value for o in objects(node, predicate) if isinstance(o, NamedNode)})

    def text(node, predicate):
        found = sorted(o.value for o in objects(node, predicate))
        return found[0] if found else None

    classes, properties = [], []
    for node in by_subject:
        types = set(objects(node, v.RDF_TYPE))
        if _CLASS in types:
            classes.append({'iri': node.value, 'label': text(node, _LABEL), 'comment': text(node, _COMMENT),
                            'subClassOf': iris(node, _SUBCLASS)})
        kind = next((name for term, name in _KINDS if term in types), None)
        if kind:
            properties.append({'iri': node.value, 'kind': kind, 'label': text(node, _LABEL),
                               'comment': text(node, _COMMENT), 'subPropertyOf': iris(node, _SUBPROPERTY),
                               'domain': iris(node, _DOMAIN), 'range': iris(node, _RANGE)})
    return {'classes': sorted(classes, key=lambda c: c['iri']),
            'properties': sorted(properties, key=lambda p: p['iri'])}


@logged
@require_http_methods(['GET'])
def profile(request):
    body = json.dumps(read(views.built_in().triples), ensure_ascii=False, separators=(',', ':'))
    return HttpResponse(body, content_type='application/json')
