"""memory-api's server serves a request made back to it while it is still
answering another (Semantic Retrieval REQ-09, the time limit's premise).

A ``/retrieve`` with semantic selection on waits on memory-semantics'
``/sparql`` (``retrieval.interface``), and every ``/sparql`` answer computes
its incompleteness signal by reading memory-api's session listing
(``semantics.records.follow``, ``index.reads.sessions_changed``). So while
memory-api answers request A it must also answer request B, made to it by
the service A waits on. With one sync worker, B waits behind A until A's
limit expires, and every selection times out.

The enforcement point is the server memory-api ships: the command in
``docker-compose.yml``, which the Dockerfile's ``CMD`` must equal. The test
starts gunicorn with exactly that command's arguments, changing only the
application (a small WSGI app whose handler for A requests B from the same
server) and the address, and asserts A gets B's answer well inside the limit.
A positive control runs the same probe on one sync worker and sees B time
out, so the probe can fail."""

import json
import os
import shlex
import socket
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

import yaml

MEMORY = Path(__file__).resolve().parent.parent
APP = 'memory.wsgi:application'
BIND = '0.0.0.0:9200'
# Request B's own wait. Shorter than memory-api's 3 s semantic time limit, so
# a cycle shows as a timeout in about a second.
CALLBACK_TIMEOUT_SECONDS = 1.0

CYCLE_APP = '''
import os
import socket
import time
import urllib.request

PORT = int(os.environ['CYCLE_PORT'])
TIMEOUT = float(os.environ['CYCLE_TIMEOUT'])


def application(environ, start_response):
    if environ['PATH_INFO'] == '/inner':
        body = b'inner'
    else:
        started = time.monotonic()
        try:
            with urllib.request.urlopen(f'http://127.0.0.1:{PORT}/inner', timeout=TIMEOUT) as reply:
                inner = reply.read().decode()
        except (socket.timeout, TimeoutError, OSError) as err:
            inner = f'timeout: {type(err).__name__}'
        body = f'{inner} {time.monotonic() - started:.3f}'.encode()
    start_response('200 OK', [('Content-Type', 'text/plain'), ('Content-Length', str(len(body)))])
    return [body]
'''


def compose_command() -> list:
    compose = yaml.safe_load((MEMORY / 'docker-compose.yml').read_text())
    command = compose['services']['memory-api']['command']
    return shlex.split(command) if isinstance(command, str) else list(command)


def dockerfile_cmd() -> list:
    lines = [line for line in (MEMORY / 'Dockerfile').read_text().splitlines() if line.startswith('CMD ')]
    assert len(lines) == 1, lines
    return json.loads(lines[0][len('CMD '):])


def _free_port() -> int:
    with socket.socket() as s:
        s.bind(('127.0.0.1', 0))
        return s.getsockname()[1]


def probe(command: list, tmp_path: Path) -> tuple:
    """Run gunicorn with ``command``'s arguments, serving the cycle app on a
    free local port; request A and return its answer and elapsed seconds."""
    assert command[0] == 'gunicorn' and command.count(APP) == 1 and command.count(BIND) == 1, command
    (tmp_path / 'cycle_app.py').write_text(CYCLE_APP)
    port = _free_port()
    args = [{APP: 'cycle_app:application', BIND: f'127.0.0.1:{port}'}.get(a, a) for a in command[1:]]
    env = dict(os.environ, CYCLE_PORT=str(port), CYCLE_TIMEOUT=str(CALLBACK_TIMEOUT_SECONDS))
    server = subprocess.Popen([sys.executable, '-m', 'gunicorn', '--pythonpath', str(tmp_path), *args],
                              cwd=tmp_path, env=env, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
    try:
        deadline = time.monotonic() + 15
        while True:
            try:
                with urllib.request.urlopen(f'http://127.0.0.1:{port}/inner', timeout=1) as reply:
                    assert reply.read() == b'inner'
                break
            except OSError:
                if server.poll() is not None or time.monotonic() > deadline:
                    raise AssertionError(f'gunicorn did not start: {server.stderr.read().decode()[-2000:]}')
                time.sleep(0.1)
        started = time.monotonic()
        with urllib.request.urlopen(f'http://127.0.0.1:{port}/outer', timeout=10) as reply:
            answer = reply.read().decode()
        return answer, time.monotonic() - started
    finally:
        server.terminate()
        try:
            server.wait(timeout=10)
        except subprocess.TimeoutExpired:
            server.kill()
            server.wait()


def test_the_dockerfile_cmd_is_the_compose_command():
    assert dockerfile_cmd() == compose_command()


def test_memory_api_answers_a_request_made_back_to_it_while_answering_another(tmp_path):
    answer, elapsed = probe(compose_command(), tmp_path)
    assert answer.startswith('inner '), answer
    assert elapsed < CALLBACK_TIMEOUT_SECONDS, (answer, elapsed)


def test_positive_control_one_sync_worker_cannot(tmp_path):
    # memory-api's command before v7.2 pass 2: gunicorn's default, one sync worker.
    answer, elapsed = probe(['gunicorn', APP, '--bind', BIND], tmp_path)
    assert answer.startswith('timeout'), answer
    assert elapsed >= CALLBACK_TIMEOUT_SECONDS
