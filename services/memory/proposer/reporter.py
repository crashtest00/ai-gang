"""memory-proposer's capacity check and status reporter (Assertions REQ-05).

This is the container's main process. At start it compares the memory
available to the container with the model's recorded requirement:

- the memory available at start is the lesser of the host's available memory
  (``MemAvailable`` in ``/proc/meminfo``, which a container reads unchanged)
  and the container's memory limit (cgroup v2 ``memory.max``, or cgroup v1
  ``memory.limit_in_bytes``); with no limit it is the host's figure;
- the requirement is ``required_bytes`` in the model's ``model.json``, which
  the image build writes from ``candidates.conf``.

When the memory is enough, it starts the text-generation runtime (llama.cpp's
``llama-server``) on port 9400 and waits for the model to load. Whatever
happens, it serves ``GET /status`` on port 9401 with one JSON object:

- ``state``: ``loading``, ``available`` or ``unavailable``; ``available`` is
  true only for ``available``;
- ``reason``: ``insufficient-capacity`` or ``model-failed`` when unavailable,
  else null;
- ``capacity``: the figures it compared (host available, container limit,
  available, required), always;
- ``error``: the load error when the model failed: the runtime's exit status
  and the last lines it logged, or the load timeout;
- ``model``, ``runtime`` and ``decoding``: what the proposal call records as
  the model's identity and version (REQ-06), and the decoding settings.

The process stays up while proposal is unavailable, so Memory can read the
reason (REQ-05); it never restarts a runtime that failed. Nothing here, nor
the runtime it starts, reaches outside the container's internal network
(REQ-13): the runtime runs with ``--offline`` and the model is baked into the
image.

The image sets everything it needs; the environment can override the
runtime's thread count (``PROPOSER_THREADS``, default 4, REQ-05's 4 vCPU),
the load timeout (``PROPOSER_LOAD_TIMEOUT``, seconds, default 900), and, for
the suite's stand-in runtime, ``PROPOSER_HOME``, ``PROPOSER_RUNTIME`` and the
two ports.
"""

from __future__ import annotations

import json
import os
import signal
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request
from collections import deque
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

RUNTIME_PORT = 9400
STATUS_PORT = 9401

INSUFFICIENT_CAPACITY = 'insufficient-capacity'
MODEL_FAILED = 'model-failed'

# cgroup v1 reports "no limit" as a page-rounded 2**63 - 1.
_V1_UNLIMITED = 2 ** 62


def host_available_bytes(meminfo: Path = Path('/proc/meminfo')) -> int:
    """The host's available memory, from ``MemAvailable`` (kB)."""
    for line in meminfo.read_text().splitlines():
        if line.startswith('MemAvailable:'):
            return int(line.split()[1]) * 1024
    raise ValueError(f'{meminfo} has no MemAvailable line')


def container_limit_bytes(cgroup: Path = Path('/sys/fs/cgroup')) -> int | None:
    """The container's memory limit, or None when it has none."""
    v2 = cgroup / 'memory.max'
    if v2.exists():
        value = v2.read_text().strip()
        return None if value == 'max' else int(value)
    v1 = cgroup / 'memory' / 'memory.limit_in_bytes'
    if v1.exists():
        value = int(v1.read_text().strip())
        return None if value >= _V1_UNLIMITED else value
    return None


def capacity(required: int, meminfo: Path = Path('/proc/meminfo'),
             cgroup: Path = Path('/sys/fs/cgroup')) -> dict:
    """REQ-05's comparison, with every figure it used."""
    host = host_available_bytes(meminfo)
    limit = container_limit_bytes(cgroup)
    available = host if limit is None else min(host, limit)
    return {
        'host_available_bytes': host,
        'limit_bytes': limit,
        'available_bytes': available,
        'required_bytes': required,
        'sufficient': available >= required,
    }


class Status:
    """What ``GET /status`` answers. Thread-safe: the supervisor writes it,
    the HTTP server reads it."""

    def __init__(self, model: dict, runtime: dict, decoding: dict):
        self._lock = threading.Lock()
        self._fields = {
            'state': 'loading', 'reason': None, 'capacity': None, 'error': None,
            'model': model, 'runtime': runtime, 'decoding': decoding,
        }

    def update(self, **fields):
        with self._lock:
            self._fields.update(fields)

    def snapshot(self) -> dict:
        with self._lock:
            body = dict(self._fields)
        body['available'] = body['state'] == 'available'
        return body


def serve(status: Status, port: int = STATUS_PORT, host: str = '0.0.0.0') -> ThreadingHTTPServer:
    """Serve ``GET /status`` from a daemon thread; return the server."""

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):  # noqa: N802 (http.server's name)
            if self.path.split('?', 1)[0] != '/status':
                self._send(404, {'error': 'not-found'})
                return
            self._send(200, status.snapshot())

        def _send(self, code, body):
            data = json.dumps(body).encode()
            self.send_response(code)
            self.send_header('Content-Type', 'application/json')
            self.send_header('Content-Length', str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def log_message(self, *args):
            pass

    server = ThreadingHTTPServer((host, port), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server


def runtime_command(runtime: str, model_dir: Path, model: dict, decoding: dict, threads: int,
                    port: int = RUNTIME_PORT) -> list[str]:
    """llama-server's command line. Temperature 0 and the fixed seed are the
    server's defaults too, so a request that omits them still decodes
    deterministically (build brief I-12). One slot: requests are served one
    at a time. No web UI, no slot listing, no tools, no downloads."""
    return [
        runtime,
        '--model', str(model_dir / 'model.gguf'),
        '--alias', model['name'],
        '--host', '0.0.0.0', '--port', str(port),
        '--ctx-size', str(decoding['context_size']),
        '--threads', str(threads),
        '--temp', str(decoding['temperature']),
        '--seed', str(decoding['seed']),
        '--parallel', '1',
        '--jinja',
        '--no-webui',
        '--no-slots',
        '--offline',
    ]


def _healthy(url: str) -> bool:
    try:
        with urllib.request.urlopen(url, timeout=5) as response:
            return response.status == 200
    except (urllib.error.URLError, OSError):
        return False


def supervise(status: Status, argv: list[str], health_url: str, load_timeout: float,
              poll: float = 1.0, on_start=None) -> int | None:
    """Start the runtime, mark the model available once it answers its health
    route, and mark it failed if it exits or does not load in time. Returns
    the runtime's exit status when it exits, or None when it was stopped for
    the load timeout. Blocks until then."""
    tail: deque[str] = deque(maxlen=30)
    try:
        process = subprocess.Popen(argv, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True,
                                   errors='replace')
    except OSError as error:
        status.update(state='unavailable', reason=MODEL_FAILED, error=f'the runtime did not start: {error}')
        return None
    if on_start is not None:
        on_start(process)

    def relay():
        for line in process.stdout:
            sys.stderr.write(line)
            tail.append(line.rstrip('\n'))

    reader = threading.Thread(target=relay, daemon=True)
    reader.start()

    def failed(message: str):
        reader.join(timeout=2)
        logged = '\n'.join(tail)
        status.update(state='unavailable', reason=MODEL_FAILED,
                      error=f'{message}' + (f'; its last lines:\n{logged}' if logged else ''))

    deadline = time.monotonic() + load_timeout
    while True:
        code = process.poll()
        if code is not None:
            failed(f'the runtime exited with status {code} while loading the model')
            return code
        if _healthy(health_url):
            status.update(state='available', reason=None, error=None)
            break
        if time.monotonic() > deadline:
            process.terminate()
            try:
                process.wait(timeout=10)
            except subprocess.TimeoutExpired:
                process.kill()
            failed(f'the model did not load within {load_timeout:g} seconds')
            return None
        time.sleep(poll)

    code = process.wait()
    failed(f'the runtime exited with status {code}')
    return code


def main() -> None:
    home = Path(os.environ.get('PROPOSER_HOME', '/opt/proposer'))
    model_dir = home / 'model'
    model = json.loads((model_dir / 'model.json').read_text())
    decoding = json.loads((home / 'decoding.json').read_text())
    runtime = {
        'name': 'llama.cpp',
        'version': os.environ.get('LLAMA_CPP_VERSION', ''),
        'commit': os.environ.get('LLAMA_CPP_COMMIT', ''),
    }
    status = Status(
        model={key: model[key] for key in ('name', 'license', 'publisher', 'revision', 'file', 'sha256')},
        runtime=runtime, decoding=decoding)
    runtime_port = int(os.environ.get('PROPOSER_RUNTIME_PORT', RUNTIME_PORT))
    serve(status, int(os.environ.get('PROPOSER_STATUS_PORT', STATUS_PORT)))

    children: list[subprocess.Popen] = []

    def stop(signum, frame):
        for child in children:
            child.terminate()
        sys.exit(0)

    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)

    figures = capacity(int(model['required_bytes']))
    status.update(capacity=figures)
    if not figures['sufficient']:
        status.update(state='unavailable', reason=INSUFFICIENT_CAPACITY)
        print(f'memory-proposer: proposal unavailable, {INSUFFICIENT_CAPACITY}: '
              f'{figures["available_bytes"]} bytes available, {figures["required_bytes"]} required',
              file=sys.stderr, flush=True)
    else:
        argv = runtime_command(os.environ.get('PROPOSER_RUNTIME', '/opt/llama.cpp/llama-server'),
                               model_dir, model, decoding, int(os.environ.get('PROPOSER_THREADS', '4')),
                               runtime_port)
        supervise(status, argv, f'http://127.0.0.1:{runtime_port}/health',
                  float(os.environ.get('PROPOSER_LOAD_TIMEOUT', '900')), on_start=children.append)
        print(f'memory-proposer: proposal unavailable, {MODEL_FAILED}', file=sys.stderr, flush=True)
    # Stay up, answering /status, until stopped.
    while True:
        time.sleep(3600)


if __name__ == '__main__':
    main()
