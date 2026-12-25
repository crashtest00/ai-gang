"""BF-054: a parent the rollup sets `done` unblocks its `blocks` dependents.

Goes through the production path: `store.transition_status` on the last
subtask, which runs `_recompute_parent_rollup` inside the same transaction.

A story is the exception: the rollup leaves it where it is, because only its
story check or a person moves it to `in-review` (Story Gate REQ-01), and its
dependents move when a person accepts it (subtask-completion.md REQ-04).
"""

from __future__ import annotations

import uuid

from workitems import store
from workitems.models import WorkItemLink

PROJECT = 'test-project'
STORY_DETAIL = {
    'behavior': 'b', 'acceptanceCriteria': 'a', 'constraints': 'c', 'edgeCases': 'e', 'outOfScope': 'o',
}


def _make(type_, status, name, **extra):
    item_id = uuid.uuid4()
    store.create_work_item({
        'id': item_id, 'project': PROJECT, 'type': type_, 'displayName': name, 'status': status,
        **({'storyDetail': STORY_DETAIL} if type_ == 'story' else {}), **extra,
    }, actor='tester')
    return item_id


def test_bf054_parent_rolled_up_to_done_unblocks_its_dependent(clean_db):
    parent = _make('task', 'in-progress', 'Parent task')
    child = _make('task', 'in-progress', 'Only child', parentId=parent)
    dependent = _make('story', 'waiting-on-dependency', 'Dependent')
    store.create_link(parent, dependent, 'blocks', actor='tester')

    store.transition_status(child, 'done', actor='tester')

    assert store.get_work_item(parent).status == 'done'
    assert store.get_work_item(dependent).status == 'ready'


def test_bf054_finished_story_unblocks_its_dependent_once_accepted(clean_db):
    story = _make('story', 'in-progress', 'Story')
    subtask = _make('task', 'in-progress', 'Only subtask', parentId=story)
    dependent = _make('story', 'waiting-on-dependency', 'Dependent')
    store.create_link(story, dependent, 'blocks', actor='tester')
    assert store.get_work_item(dependent).status == 'waiting-on-dependency'

    store.transition_status(subtask, 'done', actor='tester')

    assert store.get_work_item(story).status == 'in-progress'
    assert store.get_work_item(dependent).status == 'waiting-on-dependency'

    store.transition_status(story, 'done', actor='tester')
    assert store.get_work_item(dependent).status == 'ready'


def test_bf054_chain_of_stories_does_not_stall_after_the_first(clean_db):
    story_a = _make('story', 'in-progress', 'A')
    sub_a = _make('task', 'in-progress', 'A sub', parentId=story_a)
    story_b = _make('story', 'waiting-on-dependency', 'B')
    sub_b = _make('task', 'waiting-on-dependency', 'B sub', parentId=story_b)
    story_c = _make('story', 'waiting-on-dependency', 'C')
    store.create_link(story_a, story_b, 'blocks', actor='tester')
    store.create_link(story_b, story_c, 'blocks', actor='tester')

    store.transition_status(sub_a, 'done', actor='tester')
    store.transition_status(story_a, 'done', actor='tester')
    assert store.get_work_item(story_b).status == 'ready'
    assert store.get_work_item(story_c).status == 'waiting-on-dependency'

    store.transition_status(sub_b, 'ready', actor='tester')
    store.transition_status(sub_b, 'in-progress', actor='tester')
    store.transition_status(sub_b, 'done', actor='tester')
    assert store.get_work_item(story_b).status == 'ready'
    store.transition_status(story_b, 'done', actor='tester')
    assert store.get_work_item(story_c).status == 'ready'


def test_bf054_dependent_with_another_open_blocker_stays_waiting(clean_db):
    story = _make('story', 'in-progress', 'Story')
    subtask = _make('task', 'in-progress', 'Sub', parentId=story)
    other = _make('task', 'in-progress', 'Other blocker')
    dependent = _make('story', 'waiting-on-dependency', 'Dependent')
    store.create_link(story, dependent, 'blocks', actor='tester')
    store.create_link(other, dependent, 'blocks', actor='tester')

    store.transition_status(subtask, 'done', actor='tester')
    store.transition_status(story, 'done', actor='tester')

    assert store.get_work_item(story).status == 'done'
    assert store.get_work_item(dependent).status == 'waiting-on-dependency'
    assert WorkItemLink.objects.count() == 2
