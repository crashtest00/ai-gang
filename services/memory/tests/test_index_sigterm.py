"""``run_indexer`` stops on SIGTERM (BF-044).

``docker compose stop memory-indexer`` sends SIGTERM to the command, which
runs as the container's PID 1. Without a handler, PID 1 ignores it and the
container is killed after the grace period (exit 137). With one, the step in
hand finishes, the rest of the pass is skipped and ``handle`` returns, so
``manage.py`` exits 0.

Every Core, Redis and database touchpoint of the command is stubbed here, so
the loop's control flow is exercised alone, with a real signal delivered to
this process. The suite's other indexer tests cover what each step does.
"""

import contextlib
import os
import signal
import threading
import time

from django.core.management import call_command

from index.management.commands import run_indexer


class _Consumer:
    consumer = 'test'
    client = None

    def __init__(self, *args, **kwargs):
        pass

    def discover(self):
        pass

    def poll(self, block_ms=0):
        return 0


def _stub(monkeypatch, *, library):
    """Stub the command's collaborators; ``library`` stands in for
    ``follow.follow_library``, the step the signal arrives in."""
    calls = []

    def step(name, result=0):
        def run(*args, **kwargs):
            calls.append(name)
            return result
        return run

    monkeypatch.setattr(run_indexer, 'EventConsumer', _Consumer)
    monkeypatch.setattr(run_indexer, 'close_old_connections', lambda: None)
    monkeypatch.setattr(run_indexer, '_heartbeat', lambda: None)
    monkeypatch.setattr(run_indexer, '_core_catch_ups', step('catch_ups'))
    monkeypatch.setattr(run_indexer, '_reembed', step('reembed'))
    monkeypatch.setattr(run_indexer, 'index_status', lambda client: {'incomplete': False, 'reasons': []})
    monkeypatch.setattr(run_indexer.store, 'request_catch_up', lambda name: None)
    monkeypatch.setattr(run_indexer.store, 'index_lock', contextlib.nullcontext)
    monkeypatch.setattr(run_indexer.follow, 'follow_platform', lambda: None)
    monkeypatch.setattr(run_indexer.follow, 'follow_sessions', step('sessions'))
    monkeypatch.setattr(run_indexer.follow, 'follow_notes', step('notes'))
    monkeypatch.setattr(run_indexer.follow, 'retry_failures', step('retry'))

    def follow_library(**kwargs):
        calls.append('library')
        return run_indexer.follow.LibraryPass(library(calls), True)

    monkeypatch.setattr(run_indexer.follow, 'follow_library', follow_library)
    return calls


def test_sigterm_finishes_the_step_in_hand_and_returns(monkeypatch):
    def library(calls):
        if calls.count('library') == 1:
            os.kill(os.getpid(), signal.SIGTERM)  # arrives mid-write
            time.sleep(0.05)                       # the write goes on
            calls.append('library finished')
        return 0

    calls = _stub(monkeypatch, library=library)
    before = signal.getsignal(signal.SIGTERM)
    started = time.monotonic()

    call_command('run_indexer', max_seconds=10)   # without the fix: 10 s, or killed

    assert time.monotonic() - started < 3
    assert calls == ['catch_ups', 'sessions', 'notes', 'library', 'library finished']
    assert signal.getsignal(signal.SIGTERM) is before   # handler restored


def test_runs_off_the_main_thread_without_a_handler(monkeypatch):
    """The suite's ``IndexerRun`` runs the command in a thread, where
    ``signal.signal`` raises ValueError; there it installs nothing."""
    calls = _stub(monkeypatch, library=lambda calls: 0)
    before = signal.getsignal(signal.SIGTERM)
    errors = []

    def run():
        try:
            call_command('run_indexer', max_seconds=0.3)
        except Exception as err:  # noqa: BLE001 - asserted below
            errors.append(err)

    thread = threading.Thread(target=run)
    thread.start()
    thread.join(5)

    assert not thread.is_alive() and errors == []
    assert 'library' in calls
    assert signal.getsignal(signal.SIGTERM) is before
