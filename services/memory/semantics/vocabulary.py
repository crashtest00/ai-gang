"""The IRIs the semantic layer's code writes and reads.

Three namespaces, each a URN so that nothing about them suggests a place to
fetch from (Ontology Profile REQ-10: loading the profile fetches nothing):

    aig:   urn:vertair:ontology:     Vertair's profile terms (profile/*.ttl).
                                    The driver writes the source-reference,
                                    category and diagnostic terms itself, so
                                    they are fixed here as well as declared
                                    in the profile.
    rec:   urn:vertair:recognition:  the recognition vocabulary (REQ-02;
                                    recognition.py)
           urn:vertair:semantics:    the store's own graph names and its
                                    internal bookkeeping, never profile terms

A document is the artifact it was read from, named by the artifact's
canonical id, ``urn:vertair:artifact:<id>`` (Document Declarations REQ-04,
REQ-06: each artifact is its own node).
"""

from __future__ import annotations

import hashlib

from pyoxigraph import NamedNode

AIG = 'urn:vertair:ontology:'
REC = 'urn:vertair:recognition:'
SEMANTICS = 'urn:vertair:semantics:'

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
# A record's source reference (Record Graph REQ-08): the owner, the record's
# class and identifier, and the field or link record the statement was read from.
SOURCE_OWNER = aig('sourceOwner')
RECORD_CLASS = aig('recordClass')
RECORD_ID = aig('recordId')
RECORD_FIELD = aig('recordField')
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

# Assertions (Assertions REQ-08, REQ-09). An assertion is one node, ``aig:Claim``,
# that states its own category (``CATEGORY``), its text, the entities it is
# about (``ABOUT``, shared with diagnostics, so a query selects claims by
# ``rdf:type aig:Claim``), its evidence as source-reference nodes with their
# digests, and, once promoted, its promoter and time. ``aig:evidenceChanged``
# names each piece of a promoted fact's evidence whose text has changed.
CLAIM = aig('Claim')
ASSERTION = aig('Assertion')
PROMOTED_FACT = aig('PromotedFact')
CLAIM_TEXT = aig('claimText')
EVIDENCE = aig('evidence')
EVIDENCE_DIGEST = aig('evidenceDigest')
EVIDENCE_CHANGED = aig('evidenceChanged')
PROMOTED_BY = aig('promotedBy')
PROMOTED_AT = aig('promotedAt')

# The lifecycle vocabulary (Lifecycle Profile REQ-02): the terms a profile's
# lifecycle declarations are written in, interpreted by the fixed readers
# (profile.py's R1-R7, lifecycle/steps.py), never by code a profile holds.
LIFECYCLE_STEP = aig('LifecycleStep')
LIFECYCLE_ORDER = aig('order')
LIFECYCLE_PRODUCES = aig('produces')
LIFECYCLE_STORIES_PER = aig('storiesPer')
LIFECYCLE_REQUIRED_SECTION = aig('requiredSection')
LIFECYCLE_WORK = aig('work')
LIFECYCLE_CHECK = aig('check')
LIFECYCLE_MODEL = aig('model')
LIFECYCLE_INVOCATION = aig('invocation')
LIFECYCLE_VERSION = aig('Version')
LIFECYCLE_DOCUMENT = aig('Document')
LIFECYCLE_MECHANICAL_CHECK_WORK = aig('MechanicalCheckWork')
# The five kinds of PM Agent task a story of a step may hold.
LIFECYCLE_WORK_KINDS = (aig('DraftWork'), aig('AdjudicateWork'), aig('ClaimCheckWork'), aig('MechanicalCheckWork'),
                        aig('AuditPassWork'))

# The store's own names. Statements live in named graphs, one per source
# reference (or per inferred statement's justification, or per diagnostic);
# each graph's metadata (category, source references, rule, premises) is in
# its companion metadata graph. INTERNAL holds the driver's bookkeeping and is
# never corpus content: the query interface does not serve it.
INTERNAL_GRAPH = NamedNode(SEMANTICS + 'internal')
STATE_NODE = NamedNode(SEMANTICS + 'state')
I_PROFILE_DIGEST = NamedNode(SEMANTICS + 'profileDigest')
I_OWNER = NamedNode(SEMANTICS + 'owner')
I_STAMP = NamedNode(SEMANTICS + 'stamp')
I_KEY = NamedNode(SEMANTICS + 'key')


def digest(*parts: str) -> str:
    h = hashlib.sha256()
    for part in parts:
        h.update(part.encode('utf-8'))
        h.update(b'\x00')
    return h.hexdigest()[:40]
