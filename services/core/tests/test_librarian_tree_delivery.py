"""
Writer Working Trees REQ-10 — a request that names a tree is answered with a
file in that tree, and in no other place.

The tree's name comes from the requesting session, so every test here that
refuses one treats it as hostile input. Each goes through the real consumer.
"""

from __future__ import annotations

import shutil

import pytest

from librarian.failures import COPY_FAILED, PATH_OUTSIDE_REPOSITORY, UNKNOWN_DESTINATION_REPO
from librarian.models import ArtifactDelivery
from librarian.responses import STATUS_DELIVERED, STATUS_FAILED
from tests.librarian_support import (  # noqa: F401 - librarian_env is a fixture
    await_lock_granted, await_response, files_in, librarian_env, make_repo, publish_request, request_delivery,
    seed_artifact,
)

MOCKUP = b'-a mockup-'


def _make_tree(repo, tree_id):
    """A writer's tree beside ``src``, where the runtime creates it."""
    tree = repo.parent / 'trees' / tree_id
    tree.mkdir(parents=True)
    return tree


def _payload(artifact, tree_id, requested_path='designs/mockup.png', project='hello-web'):
    return {
        'requestedBy': 'frontend-agent', 'artifactId': str(artifact.id), 'destinationRepo': project,
        'requestedPath': requested_path, 'treeId': tree_id,
    }


def _request(env, *args, **kwargs):
    return request_delivery(env, payload=_payload(*args, **kwargs))['payload']


def _assert_refused(payload, reason=UNKNOWN_DESTINATION_REPO):
    assert payload['status'] == STATUS_FAILED, payload
    assert payload['reason'] == reason, payload
    assert not ArtifactDelivery.objects.exists()


# --- delivery ------------------------------------------------------------

def test_two_writers_each_get_the_file_in_their_own_tree(librarian_env):
    artifact = seed_artifact(MOCKUP)
    repo = make_repo(librarian_env, 'hello-web')
    trees = {name: _make_tree(repo, name) for name in ('wi-1', 'wi-2')}

    for name in trees:
        answer = _request(librarian_env, artifact, name)
        assert (answer['status'], answer['action'], answer['path']) == (
            STATUS_DELIVERED, 'copied', 'designs/mockup.png'), answer

    for tree in trees.values():
        assert files_in(tree) == ['designs/mockup.png']
        assert (tree / 'designs/mockup.png').read_bytes() == MOCKUP
    assert files_in(repo) == []
    assert set(ArtifactDelivery.objects.values_list('repository', flat=True)) == {
        'hello-web/trees/wi-1', 'hello-web/trees/wi-2'}


def test_a_copy_in_src_does_not_answer_a_request_for_a_tree(librarian_env):
    artifact = seed_artifact(MOCKUP)
    repo = make_repo(librarian_env, 'hello-web', {'elsewhere/mockup.png': MOCKUP})
    tree = _make_tree(repo, 'wi-1')

    answer = _request(librarian_env, artifact, 'wi-1')

    assert answer['action'] == 'copied', answer
    assert files_in(tree) == ['designs/mockup.png']


def test_a_second_request_for_the_same_tree_returns_the_same_file(librarian_env):
    artifact = seed_artifact(MOCKUP)
    tree = _make_tree(make_repo(librarian_env, 'hello-web'), 'wi-1')

    _request(librarian_env, artifact, 'wi-1')
    again = _request(librarian_env, artifact, 'wi-1', 'other/place.png')

    assert again['status'] == STATUS_DELIVERED, again
    assert again['path'] == 'designs/mockup.png'
    assert again['action'] != 'copied'
    assert files_in(tree) == ['designs/mockup.png']


def test_a_tree_that_was_removed_and_made_again_gets_the_file_again(librarian_env):
    artifact = seed_artifact(MOCKUP)
    repo = make_repo(librarian_env, 'hello-web')
    tree = _make_tree(repo, 'wi-1')
    _request(librarian_env, artifact, 'wi-1')
    shutil.rmtree(tree)
    _make_tree(repo, 'wi-1')

    answer = _request(librarian_env, artifact, 'wi-1')

    assert answer['action'] == 'copied', answer
    assert files_in(tree) == ['designs/mockup.png']


@pytest.mark.parametrize('extra', [{}, {'treeId': None}])
def test_a_request_without_a_tree_is_delivered_into_src(librarian_env, extra):
    artifact = seed_artifact(MOCKUP)
    repo = make_repo(librarian_env, 'hello-web')
    tree = _make_tree(repo, 'wi-1')
    payload = _payload(artifact, None)
    del payload['treeId']

    answer = request_delivery(librarian_env, payload={**payload, **extra})['payload']

    assert answer['action'] == 'copied', answer
    assert files_in(repo) == ['designs/mockup.png']
    assert files_in(tree) == []
    assert ArtifactDelivery.objects.get().repository == 'hello-web'


def test_an_encoded_name_is_used_as_it_is_and_never_decoded(librarian_env):
    artifact = seed_artifact(MOCKUP)
    repo = make_repo(librarian_env, 'hello-web')
    victim = make_repo(librarian_env, 'a.b')
    name = '%2E%2E%2F%2E%2E%2Fa%2Eb%2Fsrc'
    tree = _make_tree(repo, name)

    answer = _request(librarian_env, artifact, name)

    assert answer['action'] == 'copied', answer
    assert files_in(tree) == ['designs/mockup.png']
    assert files_in(victim) == []


def test_the_longest_name_a_directory_can_have(librarian_env):
    artifact = seed_artifact(MOCKUP)
    name = 'a' * 255
    tree = _make_tree(make_repo(librarian_env, 'hello-web'), name)

    answer = _request(librarian_env, artifact, name)

    assert answer['action'] == 'copied', answer
    assert files_in(tree) == ['designs/mockup.png']


# --- a tree id that names no tree of this project ------------------------

@pytest.mark.parametrize('tree_id', [
    '', ' ', '.', '..', '...', '/', 'wi-1/', '../src', '../../hello-desktop/src', '/etc', 'wi-1/../wi-2', 'a\\b',
    '..\\src', 'wi-1\x00', 'wi-1\n', ' wi-1', 'wi-1.json', '.making-wi-1', '.removing-wi-1', 'wi‥1',
    '%2E%2E', '%2E%2E%2Fsrc', 'wi%2D1', 'WI-1', 'a' * 256, 'a' * 5000,
    0, 1, True, False, [], ['wi-1'], {}, {'wi-1': 1},
], ids=lambda value: ascii(value)[:30])
def test_a_tree_id_that_names_no_tree_is_refused_and_writes_nothing(librarian_env, tree_id):
    artifact = seed_artifact(MOCKUP)
    repo = make_repo(librarian_env, 'hello-web')
    victim = make_repo(librarian_env, 'hello-desktop')
    _make_tree(repo, 'wi-1')
    for name in ('.making-wi-1', '.removing-wi-1'):
        _make_tree(repo, name)

    _assert_refused(_request(librarian_env, artifact, tree_id))

    assert files_in(repo.parent) == []
    assert files_in(victim.parent) == []


def test_a_tree_of_another_project_is_refused(librarian_env):
    artifact = seed_artifact(MOCKUP)
    repo = make_repo(librarian_env, 'hello-web')
    _make_tree(repo, 'wi-1')
    other = _make_tree(make_repo(librarian_env, 'hello-desktop'), 'wi-2')

    _assert_refused(_request(librarian_env, artifact, 'wi-2'))

    assert files_in(repo.parent) == []
    assert files_in(other) == []


def test_a_project_with_no_trees_directory_is_refused_and_gets_none(librarian_env):
    artifact = seed_artifact(MOCKUP)
    repo = make_repo(librarian_env, 'hello-web')

    _assert_refused(_request(librarian_env, artifact, 'wi-1'))

    assert files_in(repo) == []
    assert not (repo.parent / 'trees').exists()


def test_a_file_in_a_trees_place_is_refused(librarian_env):
    artifact = seed_artifact(MOCKUP)
    repo = make_repo(librarian_env, 'hello-web')
    (repo.parent / 'trees').mkdir()
    (repo.parent / 'trees' / 'wi-1').write_text('not a directory')

    _assert_refused(_request(librarian_env, artifact, 'wi-1'))


# --- symbolic links ------------------------------------------------------

@pytest.mark.parametrize('target', ['../../hello-desktop/src', '../src', 'wi-2', '.', '..', 'wi-1', 'absent'])
def test_a_link_in_a_trees_place_is_refused(librarian_env, target):
    artifact = seed_artifact(MOCKUP)
    repo = make_repo(librarian_env, 'hello-web')
    victim = make_repo(librarian_env, 'hello-desktop')
    _make_tree(repo, 'wi-2')
    (repo.parent / 'trees' / 'wi-1').symlink_to(target)

    _assert_refused(_request(librarian_env, artifact, 'wi-1'))

    assert files_in(repo.parent) == []
    assert files_in(victim.parent) == []


def test_a_link_in_place_of_the_trees_directory_is_refused(librarian_env):
    artifact = seed_artifact(MOCKUP)
    repo = make_repo(librarian_env, 'hello-web')
    other = _make_tree(make_repo(librarian_env, 'hello-desktop'), 'wi-1')
    (repo.parent / 'trees').symlink_to(other.parent)

    _assert_refused(_request(librarian_env, artifact, 'wi-1'))

    assert files_in(other) == []


@pytest.mark.parametrize('requested_path', [
    '../wi-2/mockup.png', '../../src/mockup.png', 'designs/../../wi-2/mockup.png', '/etc/mockup.png',
    'sibling/mockup.png', '.git/mockup.png',
])
def test_a_path_that_leaves_the_tree_is_refused(librarian_env, requested_path):
    artifact = seed_artifact(MOCKUP)
    repo = make_repo(librarian_env, 'hello-web')
    tree = _make_tree(repo, 'wi-1')
    sibling = _make_tree(repo, 'wi-2')
    (tree / 'sibling').symlink_to(sibling)

    _assert_refused(_request(librarian_env, artifact, 'wi-1', requested_path), PATH_OUTSIDE_REPOSITORY)

    assert files_in(repo.parent) == []


def test_an_encoded_separator_in_a_path_is_part_of_a_file_name(librarian_env):
    artifact = seed_artifact(MOCKUP)
    repo = make_repo(librarian_env, 'hello-web')
    tree = _make_tree(repo, 'wi-1')

    answer = _request(librarian_env, artifact, 'wi-1', '%2E%2E%2Fmockup.png')

    assert answer['path'] == '%2E%2E%2Fmockup.png', answer
    assert files_in(repo.parent) == ['trees/wi-1/%2E%2E%2Fmockup.png']
    assert files_in(tree) == ['%2E%2E%2Fmockup.png']


# --- a tree that changes while its request waits -------------------------

@pytest.mark.parametrize('requested_path', ['mockup.png', 'designs/sub/mockup.png'])
def test_a_tree_removed_while_its_request_waits_is_not_made_again(librarian_env, settings, requested_path):
    settings.LIBRARIAN_LOCK_HOLD_DELAY_MS = 2000
    artifact = seed_artifact(MOCKUP)
    repo = make_repo(librarian_env, 'hello-web')
    tree = _make_tree(repo, 'wi-1')

    message_id, cursor = publish_request(librarian_env, _payload(artifact, 'wi-1', requested_path))
    await_lock_granted(str(artifact.id), 'hello-web/trees/wi-1')
    tree.rmdir()

    _assert_refused(await_response(librarian_env, message_id, cursor)['payload'], COPY_FAILED)
    assert not tree.exists()
    assert files_in(repo.parent) == []


def test_a_tree_replaced_by_a_link_while_its_request_waits_delivers_nothing(librarian_env, settings):
    settings.LIBRARIAN_LOCK_HOLD_DELAY_MS = 2000
    artifact = seed_artifact(MOCKUP)
    repo = make_repo(librarian_env, 'hello-web')
    tree = _make_tree(repo, 'wi-1')
    sibling = _make_tree(repo, 'wi-2')

    message_id, cursor = publish_request(librarian_env, _payload(artifact, 'wi-1'))
    await_lock_granted(str(artifact.id), 'hello-web/trees/wi-1')
    tree.rmdir()
    tree.symlink_to(sibling)

    _assert_refused(await_response(librarian_env, message_id, cursor)['payload'], COPY_FAILED)
    assert list(sibling.rglob('*')) == []
