"""The IRIs the semantic layer's code writes and reads.

Three namespaces, each a URN so that nothing about them suggests a place to
fetch from (Ontology Profile REQ-10: loading the profile fetches nothing):

    aig:   urn:aigang:ontology:     AI Gang's profile terms (profile/*.ttl).
                                    The driver writes the source-reference,
                                    category and diagnostic terms itself, so
                                    they are fixed here as well as declared
                                    in the profile.
    rec:   urn:aigang:recognition:  the recognition vocabulary (REQ-02;
                                    recognition.py)
           urn:aigang:semantics:    the store's own graph names and its
                                    internal bookkeeping, never profile terms

A document is the artifact it was read from: ``artifact_iri`` names it by
the artifact's canonical id (Document Declarations REQ-04, REQ-06: each
artifact is its own node).
"""

from __future__ import annotations

import hashlib

from pyoxigraph import NamedNode

AIG = 'urn:aigang:ontology:'
REC = 'urn:aigang:recognition:'
SEMANTICS = 'urn:aigang:semantics:'

RDF = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#'
RDFS = 'http://www.w3.org/2000/01/rdf-schema#'
OWL = 'http://www.w3.org/2002/07/owl#'
XSD = 'http://www.w3.org/2001/XMLSchema#'
SH = 'http://www.w3.org/ns/shacl#'


def aig(name: str) -> NamedNode:
    return NamedNode(AIG + name)


RDF_TYPE = NamedNode(RDF + 'type')
RDF_SUBJECT = NamedNode(RDF + 'subject')
RDF_PREDICATE = NamedNode(RDF + 'predicate')
RDF_OBJECT = NamedNode(RDF + 'object')
XSD_INTEGER = NamedNode(XSD + 'integer')
XSD_DATETIME = NamedNode(XSD + 'dateTime')

# The SHACL severities. A diagnostic's level is one of them (build brief
# I-109: a SHACL diagnostic's level is its shape's sh:resultSeverity); a
# deriver's own "error" is sh:Violation and its "warning" sh:Warning.
SH_VIOLATION = NamedNode(SH + 'Violation')
SH_WARNING = NamedNode(SH + 'Warning')
SH_INFO = NamedNode(SH + 'Info')

# Statement metadata (Semantic Query Interface REQ-05; Document Declarations
# REQ-07; Ontology Profile REQ-09).
CATEGORY = aig('category')
DERIVED_FACT = aig('DerivedFact')
SOURCE_REFERENCE = aig('sourceReference')
SOURCE_REFERENCE_CLASS = aig('SourceReference')
ARTIFACT_ID = aig('artifactId')
SOURCE_UPDATED_AT = aig('sourceUpdatedAt')
SOURCE_SHA256 = aig('sourceSha256')
LINE_START = aig('lineStart')
LINE_END = aig('lineEnd')
CORE_RECORD = aig('coreRecord')
INFERRED_BY = aig('inferredBy')
PREMISE = aig('premise')

# Diagnostics (Ontology Profile REQ-05; Specification Semantics REQ-07).
DIAGNOSTIC = aig('Diagnostic')
CODE = aig('code')
LEVEL = aig('level')
ABOUT = aig('about')
SHAPE = aig('shape')
CONSTRAINT = aig('constraint')
PATH = aig('path')
VALUE = aig('value')
MESSAGE = aig('message')
LOCAL_IDENTIFIER = aig('localIdentifier')

# The store's own names. Statements live in named graphs, one per source
# reference (or per inferred statement's justification, or per diagnostic);
# each graph's metadata (category, source references, rule, premises) is in
# its companion metadata graph. INTERNAL holds the driver's bookkeeping and is
# never corpus content: the query interface does not serve it.
INTERNAL_GRAPH = NamedNode(SEMANTICS + 'internal')
STATE_NODE = NamedNode(SEMANTICS + 'state')
I_PROFILE_DIGEST = NamedNode(SEMANTICS + 'profileDigest')
I_LAYER = NamedNode(SEMANTICS + 'layer')
I_OWNER = NamedNode(SEMANTICS + 'owner')
I_KIND = NamedNode(SEMANTICS + 'kind')
I_STAMP = NamedNode(SEMANTICS + 'stamp')
I_KEY = NamedNode(SEMANTICS + 'key')


def digest(*parts: str) -> str:
    h = hashlib.sha256()
    for part in parts:
        h.update(part.encode('utf-8'))
        h.update(b'\x00')
    return h.hexdigest()[:40]


def graph_iri(name: str) -> NamedNode:
    return NamedNode(f'{SEMANTICS}graph:{name}')


def meta_iri(graph: NamedNode) -> NamedNode:
    """The companion graph holding ``graph``'s metadata."""
    return NamedNode(graph.value.replace(f'{SEMANTICS}graph:', f'{SEMANTICS}meta:', 1))


def artifact_iri(artifact_id: str) -> NamedNode:
    """A document's node: the artifact it was read from, by canonical id."""
    return NamedNode(f'urn:aigang:artifact:{artifact_id}')
