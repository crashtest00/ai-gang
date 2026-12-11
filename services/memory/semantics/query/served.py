"""The served dataset, and the query process that holds it (REQ-02,
REQ-04, REQ-06).

``Served`` keeps the query process (``worker.py``) holding exactly the
store's served graphs: the statement graphs ``urn:aigang:semantics:graph:*``
and their metadata graphs ``urn:aigang:semantics:meta:*``. Never the
driver's internal graph or the derivers' stash graphs, which the query
process therefore cannot answer from, whatever the query.

**Keeping the copy in step.** ``sync`` compares the store's served graph
names with those the query process holds, drops the gone ones and copies the
new ones, in one load. The driver names every statement graph by a digest of
its content and its metadata graph after it, so a graph's name changes
whenever its content does, and comparing names is enough. ``run_semantics``
calls ``sync`` after every derivation step, in the derivation thread, and
every query syncs before it runs, in the request's thread (starting a query
process first if there is none); each graph is written in one transaction,
so it is copied whole or not at all. The derivation stamps are read before
the store, and kept with the copy: while the driver's stamps differ from
them, a step has written the store since, and ``behind`` says so (REQ-08).

**The time bound.** A query is sent to the query process, and a reply that
does not arrive within ``TIME_LIMIT_SECONDS`` ends the process: an Oxigraph
query cannot be cancelled, so ending the process is how its cost is
bounded. The next request starts a new one and copies the served graphs
into it from the store (REQ-06). One query runs at a time.
"""

from __future__ import annotations

import logging
import os
import selectors
import subprocess
import sys
import threading
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Optional

from pyoxigraph import NamedNode, RdfFormat, serialize

from ..vocabulary import SEMANTICS
from . import worker

log = logging.getLogger('memory.semantics')

SERVED_FAMILIES = (f'{SEMANTICS}graph:', f'{SEMANTICS}meta:')
# services/memory, where ``python -m semantics.query.worker`` finds the package.
_BASE = Path(__file__).resolve().parents[2]


def is_served(graph_name: str) -> bool:
    return graph_name.startswith(SERVED_FAMILIES)


class QueryFailed(Exception):
    """The query process failed: it ended or replied with an error."""


@dataclass
class Outcome:
    """What a query came to. ``bound`` is ``'time'`` or ``'result-size'``
    when one was reached; then there is no result."""
    ok: bool
    media_type: Optional[str] = None
    body: bytes = b''
    count: int = 0
    bound: Optional[str] = None
    error: Optional[str] = None
    syntax: bool = False
    seconds: float = 0.0
    extra: dict = field(default_factory=dict)


class Served:
    def __init__(self, semantics):
        self.semantics = semantics
        self._lock = threading.Lock()    # one query process conversation at a time
        self._process: Optional[subprocess.Popen] = None
        self._held: set[str] = set()     # served graph names the query process holds
        self._stamps: Optional[dict] = None   # the derivation stamps its copy was taken at

    # --- the query process ------------------------------------------------------

    def _start(self) -> None:
        self._process = subprocess.Popen(
            [sys.executable, '-m', 'semantics.query.worker'], cwd=str(_BASE),
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=None, env=dict(os.environ))
        self._held = set()
        self._stamps = None

    def _end(self) -> None:
        process, self._process = self._process, None
        self._held, self._stamps = set(), None
        if process is not None:
            process.kill()
            process.wait()
            for stream in (process.stdin, process.stdout):
                try:
                    stream.close()
                except OSError:
                    pass

    def _exchange(self, header: dict, payload: bytes = b'', timeout: Optional[float] = None):
        """Send one request and wait for its reply; None when ``timeout``
        passed first."""
        process = self._process
        try:
            worker.send(process.stdin, header, payload)
        except (BrokenPipeError, OSError) as err:
            self._end()
            raise QueryFailed(f'the query process ended: {err}') from None
        if timeout is not None:
            with selectors.DefaultSelector() as selector:
                selector.register(process.stdout, selectors.EVENT_READ)
                if not selector.select(timeout):
                    return None
        try:
            return worker.receive(process.stdout)
        except (EOFError, OSError, ValueError) as err:
            self._end()
            raise QueryFailed(f'the query process ended: {err}') from None

    def _ensure(self) -> None:
        if self._process is None or self._process.poll() is not None:
            self._end()
            self._start()
        self._sync()

    # --- the copy -----------------------------------------------------------------

    def _current_stamps(self) -> dict:
        return dict(self.semantics.stamps)

    def _sync(self) -> None:
        stamps = self._current_stamps()
        if self._stamps is not None and stamps == self._stamps:
            return
        store = self.semantics.store
        names = {g.value for g in store.named_graphs() if isinstance(g, NamedNode) and is_served(g.value)}
        drop = sorted(self._held - names)
        quads, copied = [], set()
        for name in sorted(names - self._held):
            # Each graph is written in one transaction, so it is read whole or
            # not at all. One the driver dropped since the names were read
            # reads empty and is not held, so it is copied if it comes back.
            found = list(store.quads_for_pattern(None, None, None, NamedNode(name)))
            if found:
                quads += found
                copied.add(name)
        payload = serialize(quads, format=RdfFormat.N_QUADS) if quads else b''
        reply = self._exchange({'op': 'load', 'drop': drop}, payload)
        if not reply[0].get('ok'):
            self._end()
            raise QueryFailed(f'the query process could not load the served statements: {reply[0]}')
        self._held = (self._held - set(drop)) | copied
        self._stamps = stamps

    def sync(self) -> None:
        """Bring the query process's copy to the store as it is now."""
        with self._lock:
            if self._process is None or self._process.poll() is not None:
                self._end()
                self._start()
            self._sync()

    def behind(self) -> bool:
        """The store has been written since the copy was taken."""
        return self._stamps is None or self._current_stamps() != self._stamps

    # --- a query ------------------------------------------------------------------

    def run(self, text: str, *, time_limit: float, result_limit: int) -> Outcome:
        with self._lock:
            self._ensure()
            started = time.monotonic()
            reply = self._exchange({'op': 'query', 'text': text, 'limit': result_limit}, timeout=time_limit)
            seconds = time.monotonic() - started
            if reply is None:
                log.warning('a query reached the %ss time bound; the query process is ended', time_limit)
                self._end()
                return Outcome(ok=False, bound='time', seconds=seconds)
            header, body = reply
            if not header.get('ok'):
                return Outcome(ok=False, error=header.get('message', 'the query failed'),
                               syntax=header.get('kind') == 'syntax', seconds=seconds)
            if header.get('overflow'):
                return Outcome(ok=False, bound='result-size', count=header.get('count', 0), seconds=seconds,
                               extra={'form': header.get('form')})
            return Outcome(ok=True, media_type=header['mediaType'], body=body, count=header.get('count', 0),
                           seconds=seconds, extra={'form': header.get('form')})

    def close(self) -> None:
        with self._lock:
            self._end()
