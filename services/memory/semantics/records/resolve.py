"""What resolves across records (Record Graph REQ-04, REQ-06).

``RecordResolver`` runs in every derivation step over the whole parsed layer,
so a change to a document, a work item or a session re-resolves everything
that passes through it in the same step, and a rebuild resolves after the
documents are derived, not before (REQ-04; Ontology Profile REQ-07):

``aig:implements`` and ``unresolved-specification-link``
    A work item's specification link names a library artifact and a
    requirement id. It resolves to the entity whose document is that artifact
    and whose local identifier equals the id, among the documents currently
    derived. It does not resolve when the artifact is untyped, its document
    defines no such identifier, or its extraction is not current: each leaves
    those documents without that entity. Then there is no ``aig:implements``
    (``aig:specificationArtifact`` stays) and one warning names the work item,
    the artifact and the requirement id. The warning's subject is the work
    item, and its source reference the work item's specification link.

``aig:sentBySession``, ``aig:openedBySession``, ``aig:committedBySession``
    Records are related to sessions only through identifiers they hold
    (REQ-06). A session entity exists only for a manifest the archive holds. A
    message naming a session the archive does not hold records no relation and
    an ``unarchived-session`` warning, which goes when the session is
    archived. A manifest's pull-request URL equals a pull request's reference
    once normalized as Core normalizes it. A manifest's commit hash is
    abbreviated: it matches a commit whose full hash it is a prefix of, and
    when more than one session matches a commit every match is recorded and
    each marked ``aig:ambiguous`` on the relation's node.

A relation derived from two records carries a reference to each: one
statement is stated under each record's source reference.
"""

from __future__ import annotations

import json
from collections import defaultdict

from pyoxigraph import Literal, NamedNode

from ..derivation import Derivation, Diagnostic, Statement, View
from ..specifications.derive import IN_DOCUMENT, LOCAL_IDENTIFIER
from ..vocabulary import RDF_OBJECT, RDF_PREDICATE, RDF_SUBJECT, RDF_TYPE, SH_WARNING, XSD, digest
from .names import (AMBIGUOUS, COMMIT, COMMITTED_BY_SESSION, IMPLEMENTS, MERGED_AS, MESSAGE_SESSION,
                    OPENED_BY_SESSION, PULL_REQUEST, SENT_BY_SESSION, SESSION, SESSION_COMMIT, SESSION_PULL_REQUEST,
                    SPEC_LINK, UNARCHIVED_SESSION, UNRESOLVED_SPECIFICATION_LINK, commit_reference,
                    library_node, pull_request_node, session_node)

XSD_BOOLEAN = NamedNode(XSD + 'boolean')


class RecordResolver:
    name = 'records'

    def resolve(self, view: View, profile) -> Derivation:
        out = Derivation()
        typed = defaultdict(lambda: defaultdict(list))     # class -> node -> [source reference]
        for st in view.statements(RDF_TYPE):
            if st.object in (SESSION, PULL_REQUEST, COMMIT):
                typed[st.object][st.subject].append(st.source)
        self._specification_links(view, out)
        self._messages(view, typed[SESSION], out)
        self._pull_requests(view, typed[PULL_REQUEST], out)
        self._commits(view, typed[COMMIT], out)
        return out

    @staticmethod
    def _specification_links(view: View, out: Derivation) -> None:
        local, document = {}, {}
        for st in view.statements(LOCAL_IDENTIFIER):
            local[st.subject] = st.object.value
        for st in view.statements(IN_DOCUMENT):
            document[st.subject] = st.object
        entities = defaultdict(list)
        for node, value in local.items():
            if node in document:
                entities[(document[node], value)].append(node)
        for st in sorted(view.statements(SPEC_LINK, internal=True), key=lambda s: s.subject.value):
            link = json.loads(st.object.value)
            found = sorted(entities.get((library_node(link['artifact']), link['requirement']), ()),
                           key=lambda n: n.value)
            for entity in found:
                out.statements.append(Statement(st.subject, IMPLEMENTS, entity, st.source))
            if not found:
                work_item = st.subject.value.rsplit(':', 1)[1]
                out.diagnostics.append(Diagnostic(
                    code=UNRESOLVED_SPECIFICATION_LINK, level=SH_WARNING,
                    message=f'Work item {work_item} links artifact {link["artifact"]} and requirement '
                            f'{link["requirement"]}, which no document currently derived defines.',
                    sources=(st.source,), about=st.subject, identifier=link['requirement']))

    @staticmethod
    def _messages(view: View, sessions: dict, out: Derivation) -> None:
        for st in sorted(view.statements(MESSAGE_SESSION, internal=True), key=lambda s: s.subject.value):
            session = session_node(st.object.value)
            if session in sessions:
                for source in [st.source] + sessions[session]:
                    out.statements.append(Statement(st.subject, SENT_BY_SESSION, session, source))
            else:
                message = st.subject.value.rsplit(':', 1)[1]
                out.diagnostics.append(Diagnostic(
                    code=UNARCHIVED_SESSION, level=SH_WARNING,
                    message=f'A2A message {message} names session {st.object.value}, which the archive does not hold.',
                    sources=(st.source,), about=st.subject, identifier=st.object.value))

    @staticmethod
    def _pull_requests(view: View, pull_requests: dict, out: Derivation) -> None:
        for st in sorted(view.statements(SESSION_PULL_REQUEST, internal=True), key=lambda s: s.subject.value):
            node = pull_request_node(st.object.value)
            if node in pull_requests:
                for source in [st.source] + pull_requests[node]:
                    out.statements.append(Statement(node, OPENED_BY_SESSION, st.subject, source))

    @staticmethod
    def _commits(view: View, commits: dict, out: Derivation) -> None:
        by_prefix = defaultdict(lambda: defaultdict(list))   # prefix length -> prefix -> [(session, source)]
        for st in view.statements(SESSION_COMMIT, internal=True):
            by_prefix[len(st.object.value)][st.object.value].append((st.subject, st.source))
        for node, node_sources in sorted(commits.items(), key=lambda item: item[0].value):
            full = commit_reference(node).lower()
            matches = [(session, source) for length, prefixes in by_prefix.items() if length
                       for session, source in prefixes.get(full[:length], ())]
            ambiguous = len({session for session, _ in matches}) > 1
            for session, source in sorted(set(matches), key=lambda m: (m[0].value, m[1].key())):
                for ref in [source] + node_sources:
                    out.statements.append(Statement(node, COMMITTED_BY_SESSION, session, ref))
                if ambiguous:
                    relation = NamedNode('urn:vertair:relation:' + digest('committed', node.value, session.value))
                    out.statements += [Statement(relation, RDF_SUBJECT, node, source),
                                       Statement(relation, RDF_PREDICATE, COMMITTED_BY_SESSION, source),
                                       Statement(relation, RDF_OBJECT, session, source),
                                       Statement(relation, AMBIGUOUS, Literal('true', datatype=XSD_BOOLEAN), source)]
