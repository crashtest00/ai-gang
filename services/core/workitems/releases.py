"""
The cut of a release (Release in Vertair REQ-03 to REQ-06, Core's part, and
Release Candidate Verdict REQ-01).

The release-candidate job pins a commit and sends Core the facts of the cut.
``decide_cut`` answers whether that commit becomes the release's candidate,
and records everything that follows from the commit in the same transaction:
the base, the contents, the criteria, the draft of the notes and the proposed
version. None of it changes afterwards.

- A **contained pull request** is one of the pull requests that the job sent.
- An item **has code in the candidate** when it, or a descendant of it, has a
  contained pull request. A deleted item does not count: its pull requests
  give code neither to it nor to its ancestors.

Only a project where Core records status is decided here. For any other
project the answer is the commit that was sent, and nothing is recorded: the
gate at the request, ``store.release_request_refusal``, still applies there.
"""

from __future__ import annotations

import re
import uuid
from dataclasses import dataclass
from typing import Any, Iterable, Optional

from django.db import transaction

from . import acceptance, audit_story, store
from .materialize import _CRITERION_MARKER
from .models import WorkItem, WorkItemHistory, WorkItemReleaseDetail, WorkItemStoryDetail
from .status_vocabulary import TERMINAL_STATUSES

CUT = 'cut'
REFUSED = 'refused'
NOT_REQUESTED = 'not-requested'

EMPTY_RANGE = 'the candidate holds nothing that is not already released'

# The rule that made a proposal (REQ-06), in the order in which they apply.
DECLARED = 'declared'
FIRST_RELEASE = 'first-release'
MAJOR = 'major'
MINOR = 'minor'
PATCH = 'patch'

FIRST_VERSION = 'v0.1.0'
FEATURE_PREFIX = 'feature/'

_NUMBER = r'(0|[1-9][0-9]*)'
_VERSION = re.compile(rf'v{_NUMBER}\.{_NUMBER}\.{_NUMBER}')
# Bounds every parent walk: the store does not refuse a cycle of parents.
_MAX_DEPTH = 64


# ---------------------------------------------------------------------------
# The facts that the job sends
# ---------------------------------------------------------------------------

@dataclass(frozen=True)
class PullRequest:
    url: str
    commit: str
    branch: str
    breaking: bool


@dataclass(frozen=True)
class CutFacts:
    candidate_sha: str
    base_sha: str
    pull_requests: list[PullRequest]
    commits: list[str]
    version_tags: list[str]
    declared_version: Optional[str]
    definition_of_done: Optional[str]


def parse_facts(body: Any) -> CutFacts:
    """The body of the cut's request, or ``store.ValidationError``. Every key
    is required, so that a fact that the job left out is never read as "none":
    a missing definition of done is not an absent file."""
    facts = _object(body, 'the body')
    return CutFacts(
        candidate_sha=_commit(facts, 'candidateSha'),
        base_sha=_commit(facts, 'baseSha'),
        pull_requests=[_pull_request(entry) for entry in _list(facts, 'pullRequests')],
        commits=[_commit({'commits': entry}, 'commits') for entry in _list(facts, 'commits')],
        version_tags=[_text({'versionTags': entry}, 'versionTags') for entry in _list(facts, 'versionTags')],
        declared_version=_text(facts, 'declaredVersion', nullable=True),
        definition_of_done=_text(facts, 'definitionOfDone', nullable=True),
    )


def _pull_request(entry: Any) -> PullRequest:
    facts = _object(entry, 'an entry of pullRequests')
    url, breaking = _text(facts, 'url'), _value(facts, 'breaking')
    if not url.strip():
        raise _invalid('url must not be empty')
    if not isinstance(breaking, bool):
        raise _invalid('breaking must be true or false')
    return PullRequest(url=store.normalize_reference(url), commit=_commit(facts, 'commit'),
                       branch=_text(facts, 'branch'), breaking=breaking)


def _invalid(message: str) -> store.ValidationError:
    return store.ValidationError(f'releaseCut: {message}')


def _object(value: Any, what: str) -> dict:
    if not isinstance(value, dict):
        raise _invalid(f'{what} must be an object')
    return value


def _value(facts: dict, key: str) -> Any:
    if key not in facts:
        raise _invalid(f'{key} is required')
    return facts[key]


def _list(facts: dict, key: str) -> list:
    value = _value(facts, key)
    if not isinstance(value, list):
        raise _invalid(f'{key} must be a list')
    return value


def _text(facts: dict, key: str, *, nullable: bool = False) -> Optional[str]:
    value = _value(facts, key)
    if value is None and nullable:
        return None
    if not isinstance(value, str):
        raise _invalid(f'{key} must be text')
    return value


def _commit(facts: dict, key: str) -> str:
    value = _text(facts, key)
    if not store.COMMIT_HASH_PATTERN.fullmatch(value):
        raise _invalid(f'{key} must hold full commit hashes')
    return value


# ---------------------------------------------------------------------------
# What the candidate contains
# ---------------------------------------------------------------------------

@dataclass(frozen=True)
class Contained:
    """What the facts mean in Core's work items. ``with_code`` holds every
    item that has code in the candidate, and ``stories`` and ``items`` the ones
    that REQ-05 lists, each once, in the order of the pull requests."""

    with_code: list[WorkItem]
    stories: list[WorkItem]
    items: list[WorkItem]
    loose_pull_requests: list[PullRequest]
    story_pull_requests: list[PullRequest]


def _with_ancestors(item: WorkItem, read: dict) -> list[WorkItem]:
    """The item and its ancestors, nearest first. A deleted ancestor ends the
    chain, as if the item had no parent. ``read`` keeps each item as it was
    first read, so that the gate and the record see one status."""
    chain, parent_id = [item], item.parent_id
    while parent_id is not None and len(chain) < _MAX_DEPTH:
        if parent_id not in read:
            read[parent_id] = WorkItem.objects.filter(id=parent_id).first()
        parent = read[parent_id]
        if parent is None or parent in chain:
            break
        chain.append(parent)
        parent_id = parent.parent_id
    return chain


def contained(release: WorkItem, facts: CutFacts) -> Contained:
    """Each contained pull request resolves to work items as a deployment's
    does, and each work item to its nearest story, which can be itself."""
    read: dict = {}
    with_code: dict = {}
    stories: dict = {}
    items: dict = {}
    loose, of_stories = {}, {}
    for pull_request in facts.pull_requests:
        ids = [uuid.UUID(found) for found in store.resolve_work_items_for_reference(
            pull_request.url, message=f'the cut of release {release.id}')]
        for item_id in ids:
            if item_id not in read:
                read[item_id] = WorkItem.objects.filter(id=item_id).first()
        found = [read[item_id] for item_id in ids if read[item_id] is not None]
        if not found:
            loose.setdefault(pull_request.url, pull_request)
        for item in found:
            chain = _with_ancestors(item, read)
            with_code.update((each.id, each) for each in chain if each.id not in with_code)
            story = next((each for each in chain if each.type == 'story'), None)
            if story is None:
                items.setdefault(item.id, item)
            else:
                stories.setdefault(story.id, story)
                of_stories.setdefault(pull_request.url, pull_request)
    return Contained(list(with_code.values()), list(stories.values()), list(items.values()),
                     list(loose.values()), list(of_stories.values()))


def _contents(found: Contained, facts: CutFacts) -> dict:
    """REQ-05's record. Every commit with no pull request is listed, so that
    its code stays visible to the person. A commit that an item recorded is
    listed too, because only a pull request is resolved to its items."""
    def entry(item: WorkItem) -> dict:
        return {'id': str(item.id), 'name': item.display_name, 'status': item.status}

    return {
        'stories': [entry(story) for story in found.stories],
        'items': [entry(item) for item in found.items],
        'pullRequests': [{'url': each.url, 'commit': each.commit, 'branch': each.branch}
                         for each in found.loose_pull_requests],
        'commits': list(dict.fromkeys(facts.commits)),
    }


def _one_line(name: str) -> str:
    return ' '.join(name.split())


def _draft_notes(stories: Iterable[WorkItem]) -> Optional[str]:
    lines = []
    for story in stories:
        line, baseline = f'- {_one_line(story.display_name)}', store.work_item_baseline(story)
        lines.append(f'{line} ({baseline})' if baseline in ('cancelled', 'failed') else line)
    return '\n'.join(lines) or None


# ---------------------------------------------------------------------------
# The gate (REQ-04)
# ---------------------------------------------------------------------------

def gate(found: Contained, facts: CutFacts) -> Optional[store.ReleaseRefusal]:
    """The refusal of this candidate, or None. An item at `in-review` holds
    it, and so does an open story, but only when it has code in the
    candidate."""
    if not facts.pull_requests and not facts.commits:
        return store.ReleaseRefusal(EMPTY_RANGE)
    outstanding = []
    for item in found.with_code:
        baseline = store.work_item_baseline(item)
        if (item.type != 'release' and baseline == 'in-review') or (
                item.type == 'story' and baseline not in TERMINAL_STATUSES):
            outstanding.append(item)
    return store.beta_queue_refusal(outstanding) if outstanding else None


# ---------------------------------------------------------------------------
# The proposed version (REQ-06)
# ---------------------------------------------------------------------------

def parse_version(tag: str) -> Optional[tuple[int, int, int]]:
    """``v<major>.<minor>.<patch>`` as three numbers, or None for any other
    form."""
    match = _VERSION.fullmatch(tag)
    return tuple(int(part) for part in match.groups()) if match else None


def propose_version(facts: CutFacts, found: Contained) -> tuple[str, str, Optional[str]]:
    """The proposal, the rule that made it and the last version tag."""
    versions = [version for version in map(parse_version, facts.version_tags) if version is not None]
    last = max(versions, default=None)
    last_tag = _tag(*last) if last else None

    declared = parse_version(f'v{facts.declared_version}') if facts.declared_version is not None else None
    if declared is not None and (last is None or declared > last):
        return _tag(*declared), DECLARED, last_tag
    if last is None:
        return FIRST_VERSION, FIRST_RELEASE, None
    major, minor, patch = last
    if any(each.breaking for each in facts.pull_requests):
        return _tag(major + 1, 0, 0), MAJOR, last_tag
    if any(each.branch.startswith(FEATURE_PREFIX) for each in found.story_pull_requests):
        return _tag(major, minor + 1, 0), MINOR, last_tag
    return _tag(major, minor, patch + 1), PATCH, last_tag


def _tag(major: int, minor: int, patch: int) -> str:
    return f'v{major}.{minor}.{patch}'


# ---------------------------------------------------------------------------
# The criteria and the check (Release Candidate Verdict REQ-01)
# ---------------------------------------------------------------------------

def criteria_of(stories: list[WorkItem], definition_of_done: Optional[str]) -> list[str]:
    """Each contained story's criteria, then each list entry of the release
    definition of done. Each line begins with its source: the fixed first word
    keeps a story name that begins with a list marker whole, because
    `qe-report` removes such a marker. Equal lines are one criterion."""
    fields = dict(WorkItemStoryDetail.objects.filter(work_item_id__in=[story.id for story in stories])
                  .values_list('work_item_id', 'acceptance_criteria'))
    lines = [f'Story {_one_line(story.display_name)}: {text}'
             for story in stories for text in acceptance.split_criteria(fields.get(story.id))]
    entries = '\n'.join(line for line in re.split(r'\r?\n', definition_of_done or '')
                        if _CRITERION_MARKER.match(line.strip()))
    lines += [f'Release: {text}' for text in acceptance.split_criteria(entries)]
    return list(dict.fromkeys(lines))


def check_id(detail: Optional[WorkItemReleaseDetail]) -> Optional[uuid.UUID]:
    """The id of the check of this release's candidate, or None when there is
    no candidate or no criterion to check. Every reader takes it from here."""
    if detail is None or not detail.candidate_sha or not detail.criteria:
        return None
    return uuid.uuid5(detail.work_item_id, detail.candidate_sha)


# ---------------------------------------------------------------------------
# The decision (REQ-03)
# ---------------------------------------------------------------------------

def _answer(decision: str, candidate_sha: Optional[str] = None) -> dict:
    answer = {'decision': decision}
    if candidate_sha is not None:
        answer['candidateSha'] = candidate_sha
    return answer


def _request_key(release: WorkItem) -> Optional[str]:
    """The refusal's ``source_message_id``: one for each request, which is the
    release's newest move to `in-progress`."""
    row = (WorkItemHistory.objects.filter(work_item_id=release.id, field='status', new_value='in-progress')
           .order_by('-occurred_at', '-id').first())
    return f'release-cut:{row.id}' if row else None


@transaction.atomic
def decide_cut(release_id, body: Any) -> dict:
    """REQ-03's table, under the release's row lock. A recorded candidate is
    the answer whatever commit was sent, so a trigger that is delivered twice
    and a re-run after Beta has moved both go on with it. The move back to
    `proposed` publishes no release event."""
    facts = parse_facts(body)
    release = WorkItem.objects.select_for_update().filter(id=release_id, type='release').first()
    if release is None:
        raise _invalid(f'no release work item {release_id}')
    if not audit_story.records_in_local_mode(release.project):
        return _answer(CUT, facts.candidate_sha)
    if release.status != 'in-progress':
        return _answer(NOT_REQUESTED)

    detail = (WorkItemReleaseDetail.objects.filter(work_item_id=release.id).first()
              or WorkItemReleaseDetail(work_item=release))
    if detail.candidate_sha:
        return _answer(CUT, detail.candidate_sha)

    found = contained(release, facts)
    refusal = gate(found, facts)
    if refusal is not None:
        store.post_release_rejection(release, refusal, source_message_id=_request_key(release))
        store._transition_status_core(release.id, 'proposed', actor=store.RELEASE_REJECTION_AUTHOR)
        return _answer(REFUSED)

    detail.candidate_sha = facts.candidate_sha
    detail.base_sha = facts.base_sha
    detail.contents = _contents(found, facts)
    detail.criteria = criteria_of(found.stories, facts.definition_of_done)
    detail.proposed_version, detail.proposal_rule, detail.last_version_tag = propose_version(facts, found)
    if not (detail.release_notes or '').strip():
        detail.release_notes = _draft_notes(found.stories)
    detail.save()
    return _answer(CUT, detail.candidate_sha)
