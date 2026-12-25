"""The library pass is bounded (BF-080).

``run_indexer`` used to index every library file that was behind in one
pass, reading no event and writing no heartbeat until it ended: on the
install on December 24, 2026 that pass ran for hours. Now each turn of the
running loop gives it about ``run_indexer.LIBRARY_TURN_SECONDS``, checked
between files, and the loop comes back to its start before it goes on.

Here that limit is 0, so each turn indexes exactly one file (the first file
of a turn is always tried) and nothing waits on a real clock. The library
pass, ``follow.follow_library``, and the extraction records it reads are
real; the command's other collaborators are stubbed as in
``test_index_sigterm.py``, and each call is recorded in order. The loop
ends by SIGTERM, sent from the event read once the library is caught up.
"""

import contextlib
import os
import signal

import pytest
from django.core.management import call_command

from index import follow, store
from index.management.commands import run_indexer
from index.models import IndexCursor, IndexFailure, IndexSource
from index.status import index_status
from tests.index_support import extraction

pytestmark = pytest.mark.django_db(transaction=True)


def _caught_up():
    return IndexCursor.objects.filter(name=follow.LIBRARY, caught_up=True).exists()


def _indexed(artifact_id):
    return IndexSource.objects.filter(source_key=f'artifact:{artifact_id}').exists()


@pytest.fixture
def indexer(monkeypatch, settings):
    """Run the command over real library files; returns ``(run, calls)``.

    ``calls`` records ``'heartbeat'``, ``('poll', block_ms)`` and
    ``('file', artifact_id)`` in the order the loop makes them. ``failing``
    names artifacts whose indexing raises; ``on_file`` is called before each
    file is indexed."""
    settings.MEMORY_INDEX_LIBRARY_FOLLOW_SECONDS = 3600  # a turn that waited for it would never come
    monkeypatch.setattr(run_indexer, 'LIBRARY_TURN_SECONDS', 0)
    calls = []
    hooks = {'failing': set(), 'on_file': None}

    class Consumer:
        consumer = 'test'
        client = None

        def __init__(self, *args, **kwargs):
            pass

        def discover(self):
            pass

        def poll(self, block_ms=0):
            calls.append(('poll', block_ms))
            if _caught_up():
                os.kill(os.getpid(), signal.SIGTERM)
            return 0

    real_index = follow.index_library_file

    def index_library_file(artifact_id):
        calls.append(('file', artifact_id))
        if hooks['on_file'] is not None:
            hooks['on_file'](artifact_id)
        if artifact_id in hooks['failing']:
            raise ValueError('a file that cannot be indexed')
        real_index(artifact_id)

    monkeypatch.setattr(run_indexer, 'EventConsumer', Consumer)
    monkeypatch.setattr(run_indexer, 'close_old_connections', lambda: None)
    monkeypatch.setattr(run_indexer, '_heartbeat', lambda: calls.append('heartbeat'))
    monkeypatch.setattr(run_indexer, '_core_catch_ups', lambda: 0)
    monkeypatch.setattr(run_indexer, '_reembed', lambda: 0)
    monkeypatch.setattr(run_indexer, 'index_status', lambda client: {'incomplete': False, 'reasons': []})
    monkeypatch.setattr(run_indexer.store, 'request_catch_up', lambda name: None)
    monkeypatch.setattr(run_indexer.store, 'index_lock', contextlib.nullcontext)
    monkeypatch.setattr(run_indexer.follow, 'follow_platform', lambda: None)
    monkeypatch.setattr(run_indexer.follow, 'follow_sessions', lambda: 0)
    monkeypatch.setattr(run_indexer.follow, 'follow_notes', lambda: 0)
    monkeypatch.setattr(run_indexer.follow, 'retry_failures', lambda: 0)  # the pass alone, no retry
    monkeypatch.setattr(follow, 'index_library_file', index_library_file)

    def run(**options):
        before = signal.getsignal(signal.SIGTERM)
        options.setdefault('max_seconds', 30)  # a bound, should the pass never finish
        call_command('run_indexer', **options)
        assert signal.getsignal(signal.SIGTERM) is before
        return calls

    run.hooks = hooks
    return run


def _files(n):
    return [extraction(text=f'Field notes on the heron colony, page {i}.')[0] for i in range(n)]


def _tried(calls):
    return [call[1] for call in calls if isinstance(call, tuple) and call[0] == 'file']


def test_a_long_pass_lets_the_loop_write_the_heartbeat_and_read_events_between_turns(indexer):
    files = _files(3)

    calls = indexer()

    assert _tried(calls) == files
    first, last = calls.index(('file', files[0])), calls.index(('file', files[-1]))
    between = calls[first:last]
    assert 'heartbeat' in between
    polls = [call for call in between if isinstance(call, tuple) and call[0] == 'poll']
    assert polls and all(block_ms == 0 for _, block_ms in polls)   # files left: the read does not block
    assert all(_indexed(a) for a in files)
    assert _caught_up()


def test_the_library_is_not_caught_up_until_the_last_file(indexer):
    files = _files(3)
    seen = []

    def on_file(artifact_id):
        seen.append((artifact_id, _caught_up()))
        if artifact_id == files[1]:
            assert 'library: not indexed yet' in index_status()['reasons']

    indexer.hooks['on_file'] = on_file
    indexer()

    assert seen == [(a, False) for a in files]
    assert _caught_up()
    assert 'library: not indexed yet' not in index_status()['reasons']


def test_sigterm_inside_the_pass_stops_it_after_the_file_in_hand(indexer, monkeypatch):
    monkeypatch.setattr(run_indexer, 'LIBRARY_TURN_SECONDS', 3600)   # one turn would take every file
    files = _files(4)

    def on_file(artifact_id):
        if artifact_id == files[1]:
            os.kill(os.getpid(), signal.SIGTERM)   # arrives while this file is in hand

    indexer.hooks['on_file'] = on_file
    calls = indexer()

    assert _tried(calls) == files[:2]
    assert _indexed(files[1])                      # the file in hand finished
    assert not _indexed(files[2]) and not _indexed(files[3])
    assert not _caught_up()


def test_a_failing_file_does_not_hold_back_the_files_after_it(indexer):
    files = _files(3)                              # oldest first: the failing one is tried first
    indexer.hooks['failing'] = {files[0]}

    calls = indexer()

    # It fails on the first turn, so the turns after it take the files after
    # it, and the pass does not try it again: it finishes once they are done.
    assert _tried(calls) == files
    assert _indexed(files[1]) and _indexed(files[2]) and not _indexed(files[0])
    assert IndexFailure.objects.filter(source_key=f'artifact:{files[0]}', attempts=1).exists()
    assert _caught_up()


def test_a_file_that_failed_before_the_pass_is_tried_after_the_others():
    """``library_behind`` puts a recorded failure last, so the next pass
    tries every other file first; an unlimited pass still tries it."""
    files = _files(3)

    def fail():
        raise ValueError('failed before this pass')

    follow._guarded(f'artifact:{files[0]}', store.library_class(files[0]),
                    {'read': follow.LIBRARY, 'artifactId': files[0]}, fail)

    assert follow.library_behind() == [files[1], files[2], files[0]]
    assert follow.follow_library() == follow.LibraryPass(3, True)
    assert all(_indexed(a) for a in files)


def test_once_still_indexes_every_file(indexer):
    files = _files(3)

    calls = indexer(once=True, max_seconds=None)

    assert _tried(calls) == files
    assert calls.count('heartbeat') == 1           # one turn
    assert all(_indexed(a) for a in files)
    assert _caught_up()
