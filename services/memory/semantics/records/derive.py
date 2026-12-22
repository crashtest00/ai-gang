"""The record source: what each record derives (Record Graph REQ-02, REQ-03,
REQ-08).

Keyed by record (``<class>:<id>``), the source's stamp for a key is the
digest of the record as the mirror holds it, so a record is derived when its
owner's read first returns it changed and what its previous state derived is
replaced (REQ-09). Each record states only what it itself holds:

``work_item``
    the work item entity; its parent, the links it is the origin of, its
    specification link (``aig:specificationArtifact``, and the pair kept for
    the resolver to turn into ``aig:implements``, REQ-04) and its informing
    artifact links.
``comment``
    the comment entity and ``aig:hasComment``.
``delivery_artifact``
    the pull request, commit, CI build or deployment entity and
    ``aig:produced``; for a commit paired with a pull request,
    ``aig:mergedAs`` (REQ-05). A completion marker is no entity.
``a2a_task``
    the Task, its ``aig:hasTask``, its messages and ``aig:hasMessage``; each
    message's session id is kept for the resolver (REQ-06).
``session``
    the session entity of a manifest the archive holds; its pull requests and
    commit hashes are kept for the resolver.

Every statement's source reference names the owner, the record's class and
identifier and the field or link record it was read from (REQ-08). Where a
record holds the link, the record's owner holds it as a field of the
record that names it: a comment, delivery artifact or link of a work item is
read through the work item's full record, so its reference is the work item's
with the comment, artifact or link as the field.
"""

from __future__ import annotations

import json
from typing import Optional

from pyoxigraph import Literal, NamedNode

from ..derivation import Derivation, Poll, SourceReference, Statement, record_reference
from ..vocabulary import RDF_OBJECT, RDF_PREDICATE, RDF_SUBJECT, RDF_TYPE, digest
from . import follow
from .follow import RecordFollower
from .names import (A2A_MESSAGE, A2A_TASK, COMMENT, HAS_COMMENT, HAS_MESSAGE, HAS_TASK, IDENTITY, INFORMED_BY,
                    KIND_CLASS, LINKED_WORK_ITEM, LINK_TYPE, MERGED_AS, MESSAGE_SESSION, PARENT_WORK_ITEM, PRODUCED,
                    SESSION, SESSION_COMMIT, SESSION_PULL_REQUEST, SPECIFICATION_ARTIFACT, SPEC_LINK, WORK_ITEM,
                    comment_node, delivery_node, library_node, message_node, normalize_reference,
                    pull_request_node, session_node, task_node, work_item_node)


def _core(work_item_id: str, field: str) -> SourceReference:
    return record_reference('core', 'work_item', work_item_id, field)


class RecordSource:
    name = 'records'

    def __init__(self, follower: RecordFollower):
        self.follower = follower

    def poll(self) -> Poll:
        self.follower.ensure_loaded()
        return Poll(self.follower.stamps(), complete=True)

    def pending(self) -> list[str]:
        return self.follower.pending()

    def derive(self, key: str, profile) -> Optional[Derivation]:
        kind, _ = follow.split_key(key)
        payload = self.follower.payload(key)
        if payload is None:
            return None
        out = Derivation(stamp=follow.stamp_of(payload))
        {follow.WORK_ITEM: self._work_item, follow.COMMENT: self._comment,
         follow.DELIVERY_ARTIFACT: self._delivery_artifact, follow.A2A_TASK: self._task,
         follow.SESSION: self._session}[kind](payload, out)
        return out

    # --- Core's work items ---------------------------------------------------------

    @staticmethod
    def _entity(out: Derivation, node: NamedNode, cls: NamedNode, identity: str, ref: SourceReference) -> None:
        out.statements += [Statement(node, RDF_TYPE, cls, ref), Statement(node, IDENTITY, Literal(identity), ref)]

    def _work_item(self, record: dict, out: Derivation) -> None:
        work_item_id = record['id']
        wi = work_item_node(work_item_id)
        self._entity(out, wi, WORK_ITEM, work_item_id, _core(work_item_id, 'id'))
        if record['parent_id']:
            out.statements.append(Statement(wi, PARENT_WORK_ITEM, work_item_node(record['parent_id']),
                                            _core(work_item_id, 'parent_id')))
        for link in record['links']:
            if link['from_work_item_id'] != work_item_id:
                continue    # the link is recorded once, by the work item it starts from
            ref = _core(work_item_id, f'links[{link["id"]}]')
            target = work_item_node(link['to_work_item_id'])
            relation = NamedNode('urn:vertair:relation:' + digest('link', link['id']))
            out.statements += [Statement(wi, LINKED_WORK_ITEM, target, ref),
                               Statement(relation, RDF_SUBJECT, wi, ref), Statement(relation, RDF_PREDICATE,
                                                                                     LINKED_WORK_ITEM, ref),
                               Statement(relation, RDF_OBJECT, target, ref)]
            if link['link_type'] is not None:
                out.statements.append(Statement(relation, LINK_TYPE, Literal(link['link_type']), ref))
        spec = record['specification_link']
        if spec:
            out.statements.append(Statement(wi, SPECIFICATION_ARTIFACT, library_node(spec['artifact_id']),
                                            _core(work_item_id, 'specification_link.artifact_id')))
            out.internal.append(Statement(wi, SPEC_LINK, Literal(json.dumps(
                {'artifact': spec['artifact_id'], 'requirement': spec['requirement_id']}, sort_keys=True)),
                _core(work_item_id, 'specification_link')))
        for link in record['artifact_links']:
            out.statements.append(Statement(wi, INFORMED_BY, library_node(link['artifact_id']),
                                            _core(work_item_id, f'artifact_links[{link["id"]}]')))

    def _comment(self, record: dict, out: Derivation) -> None:
        node = comment_node(record['id'])
        ref = _core(record['work_item_id'], f'comments[{record["id"]}]')
        self._entity(out, node, COMMENT, record['id'], ref)
        out.statements.append(Statement(work_item_node(record['work_item_id']), HAS_COMMENT, node, ref))

    def _delivery_artifact(self, record: dict, out: Derivation) -> None:
        kind = record['artifact_type']
        if kind not in KIND_CLASS or not record['reference']:
            return      # a completion marker (store.py ASSOCIATION_KINDS): no entity
        reference = normalize_reference(record['reference'])
        node = delivery_node(kind, reference)
        ref = _core(record['work_item_id'], f'artifacts[{record["id"]}]')
        self._entity(out, node, KIND_CLASS[kind], reference, ref)
        out.statements.append(Statement(work_item_node(record['work_item_id']), PRODUCED, node, ref))
        if kind == 'commit' and record['pull_request_ref']:
            out.statements.append(Statement(pull_request_node(normalize_reference(record['pull_request_ref'])),
                                            MERGED_AS, node, _core(record['work_item_id'],
                                                                   f'artifacts[{record["id"]}].pull_request_ref')))

    # --- A2A Tasks ---------------------------------------------------------------------

    def _task(self, record: dict, out: Derivation) -> None:
        task_id = record['id']
        task = task_node(task_id)

        def ref(field):
            return record_reference('core', 'a2a_task', task_id, field)

        self._entity(out, task, A2A_TASK, task_id, ref('id'))
        if record['workItemId']:
            out.statements.append(Statement(work_item_node(record['workItemId']), HAS_TASK, task, ref('workItemId')))
        for message in record['messages']:
            node = message_node(message['messageId'])
            field = f'messages[{message["messageId"]}]'
            self._entity(out, node, A2A_MESSAGE, message['messageId'], ref(field))
            out.statements.append(Statement(task, HAS_MESSAGE, node, ref(field)))
            if message['sessionId']:
                out.internal.append(Statement(node, MESSAGE_SESSION, Literal(message['sessionId']),
                                              ref(f'{field}.metadata.sessionId')))

    # --- Memory's session archive ------------------------------------------------------

    def _session(self, record: dict, out: Derivation) -> None:
        session_id = record['session_id']
        node = session_node(session_id)

        def ref(field):
            return record_reference('memory', 'session', session_id, field)

        self._entity(out, node, SESSION, session_id, ref('session_id'))
        for url in sorted(set(record['pull_requests'])):
            out.internal.append(Statement(node, SESSION_PULL_REQUEST, Literal(url), ref(f'pull_requests[{url}]')))
        for commit in sorted(set(record['commits'])):
            out.internal.append(Statement(node, SESSION_COMMIT, Literal(commit), ref(f'commits[{commit}]')))
