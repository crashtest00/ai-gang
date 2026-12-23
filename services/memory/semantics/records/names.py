"""The names the record graph gives records (Record Graph REQ-02), and the
terms it writes.

Every record is named by an IRI built from the identifier its owner already
holds for it. A pull request, CI build or deployment is named by Core's
normalized reference (``normalize_reference``, which is Core's
``workitems/store.py`` ``normalize_reference``, restated here because Memory
reads Core only over HTTP), so one pull request recorded on two work items is
one entity.
"""

from __future__ import annotations

from urllib.parse import quote, unquote, urlsplit, urlunsplit

from pyoxigraph import NamedNode

from ..vocabulary import aig

# Core's four association kinds (workitems/store.py ASSOCIATION_KINDS). A
# delivery-artifact row whose artifact_type is anything else is a completion
# marker, and is not recorded (REQ-02).
KIND_CLASS = {
    'pull_request': aig('PullRequest'),
    'commit': aig('Commit'),
    'ci_build': aig('CIBuild'),
    'deployment': aig('Deployment'),
}
KIND_IRI = {
    'pull_request': 'urn:vertair:pull-request:',
    'commit': 'urn:vertair:commit:',
    'ci_build': 'urn:vertair:ci-build:',
    'deployment': 'urn:vertair:deployment:',
}

WORK_ITEM, COMMENT, A2A_TASK, A2A_MESSAGE, SESSION = (aig(n) for n in (
    'WorkItem', 'Comment', 'A2ATask', 'A2AMessage', 'Session'))
PULL_REQUEST, COMMIT = KIND_CLASS['pull_request'], KIND_CLASS['commit']

IDENTITY = aig('identity')
IMPLEMENTS = aig('implements')
SPECIFICATION_ARTIFACT = aig('specificationArtifact')
PARENT_WORK_ITEM = aig('parentWorkItem')
LINKED_WORK_ITEM = aig('linkedWorkItem')
INFORMED_BY = aig('informedBy')
HAS_COMMENT = aig('hasComment')
HAS_TASK = aig('hasTask')
HAS_MESSAGE = aig('hasMessage')
PRODUCED = aig('produced')
MERGED_AS = aig('mergedAs')
SENT_BY_SESSION = aig('sentBySession')
OPENED_BY_SESSION = aig('openedBySession')
COMMITTED_BY_SESSION = aig('committedBySession')
LINK_TYPE = aig('linkType')
AMBIGUOUS = aig('ambiguous')

# What derivers keep for the resolver, never served (derivation.Derivation.internal).
STASH = 'urn:vertair:semantics:records:'
SPEC_LINK = NamedNode(STASH + 'specificationLink')          # work item -> JSON {artifact, requirement}
MESSAGE_SESSION = NamedNode(STASH + 'messageSession')       # message -> session id
SESSION_PULL_REQUEST = NamedNode(STASH + 'pullRequest')     # session -> normalized pull-request reference
SESSION_COMMIT = NamedNode(STASH + 'commit')                # session -> abbreviated commit hash

UNRESOLVED_SPECIFICATION_LINK = 'unresolved-specification-link'
UNARCHIVED_SESSION = 'unarchived-session'


def normalize_reference(reference):
    """canonical-delivery-state.md REQ-01's normalization, as Core applies it:
    lower-case scheme, host, owner and repository; no trailing slash, query or
    fragment. A reference that is not a URL is returned stripped."""
    if reference is None:
        return None
    text = str(reference).strip()
    if not text:
        return text
    parsed = urlsplit(text)
    if not parsed.scheme or not parsed.netloc:
        return text
    segments = parsed.path.rstrip('/').split('/')
    for index in (1, 2):
        if len(segments) > index:
            segments[index] = segments[index].lower()
    return urlunsplit((parsed.scheme.lower(), parsed.netloc.lower(), '/'.join(segments), '', ''))


def _node(prefix: str, identifier: str) -> NamedNode:
    return NamedNode(prefix + quote(str(identifier), safe=":/@._-~"))


def work_item_node(work_item_id) -> NamedNode:
    return _node('urn:vertair:work-item:', work_item_id)


def comment_node(comment_id) -> NamedNode:
    return _node('urn:vertair:comment:', comment_id)


def task_node(task_id) -> NamedNode:
    return _node('urn:vertair:a2a-task:', task_id)


def message_node(message_id) -> NamedNode:
    return _node('urn:vertair:a2a-message:', message_id)


def session_node(session_id) -> NamedNode:
    return _node('urn:vertair:session:', session_id)


def delivery_node(kind: str, reference: str) -> NamedNode:
    return _node(KIND_IRI[kind], reference)


def pull_request_node(reference: str) -> NamedNode:
    return delivery_node('pull_request', reference)


def library_node(artifact_id) -> NamedNode:
    return NamedNode(f'urn:vertair:artifact:{artifact_id}')


def commit_reference(node: NamedNode) -> str:
    """The reference a commit node was named by."""
    return unquote(node.value[len(KIND_IRI['commit']):])
