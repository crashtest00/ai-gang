"""memory-proposer's capacity check and status reporter (Assertions REQ-05).

The figures come from files the kernel writes (``/proc/meminfo`` and the
cgroup's memory files), so the unit checks give them as files. The end-to-end
checks run ``proposer/reporter.py`` itself, as the container runs it, with a
stand-in for llama.cpp's server: a small program that answers the runtime's
``/health`` route, or fails to load.
"""

import json
import os
import socket
import subprocess
import sys
import textwrap
import time
import urllib.error
import urllib.request
from pathlib import Path

import pytest

from proposer import reporter

PROPOSER = Path(__file__).resolve().parent.parent / 'proposer'


def meminfo(tmp_path, available_kib):
    path = tmp_path / 'meminfo'
    path.write_text(f'MemTotal:       32000000 kB\nMemFree:         1000000 kB\n'
                    f'MemAvailable:   {available_kib} kB\nBuffers:          100000 kB\n')
    return path


def cgroup_v2(tmp_path, value):
    root = tmp_path / 'cgroup'
    root.mkdir()
    (root / 'memory.max').write_text(f'{value}\n')
    return root


def cgroup_v1(tmp_path, value):
    root = tmp_path / 'cgroup'
    (root / 'memory').mkdir(parents=True)
    (root / 'memory' / 'memory.limit_in_bytes').write_text(f'{value}\n')
    return root


# --- the figures ---------------------------------------------------------------------------------

def test_host_available_memory_is_memavailable_in_bytes(tmp_path):
    assert reporter.host_available_bytes(meminfo(tmp_path, 2_000_000)) == 2_000_000 * 1024


def test_host_available_memory_refuses_a_meminfo_without_memavailable(tmp_path):
    path = tmp_path / 'meminfo'
    path.write_text('MemTotal: 1 kB\n')
    with pytest.raises(ValueError):
        reporter.host_available_bytes(path)


@pytest.mark.parametrize('make, value, expected', [
    (cgroup_v2, 8589934592, 8589934592),
    (cgroup_v2, 'max', None),
    (cgroup_v1, 4294967296, 4294967296),
    (cgroup_v1, 9223372036854771712, None),
])
def test_container_limit_reads_cgroup_v2_and_v1(tmp_path, make, value, expected):
    assert reporter.container_limit_bytes(make(tmp_path, value)) == expected


def test_container_limit_is_none_without_a_memory_controller(tmp_path):
    (tmp_path / 'cgroup').mkdir()
    assert reporter.container_limit_bytes(tmp_path / 'cgroup') is None


def test_available_memory_is_the_lesser_of_host_and_limit(tmp_path):
    figures = reporter.capacity(5 * 2 ** 30, meminfo(tmp_path, 20 * 2 ** 20), cgroup_v2(tmp_path, 4 * 2 ** 30))
    assert figures == {
        'host_available_bytes': 20 * 2 ** 30, 'limit_bytes': 4 * 2 ** 30, 'available_bytes': 4 * 2 ** 30,
        'required_bytes': 5 * 2 ** 30, 'sufficient': False,
    }


def test_host_memory_counts_when_it_is_below_the_limit(tmp_path):
    figures = reporter.capacity(3 * 2 ** 30, meminfo(tmp_path, 2 * 2 ** 20), cgroup_v2(tmp_path, 8 * 2 ** 30))
    assert figures['available_bytes'] == 2 * 2 ** 30
    assert figures['sufficient'] is False


def test_without_a_limit_the_host_figure_is_available(tmp_path):
    figures = reporter.capacity(3 * 2 ** 30, meminfo(tmp_path, 4 * 2 ** 20), cgroup_v2(tmp_path, 'max'))
    assert figures['limit_bytes'] is None
    assert figures['available_bytes'] == 4 * 2 ** 30
    assert figures['sufficient'] is True


def test_exactly_the_requirement_is_enough(tmp_path):
    figures = reporter.capacity(4 * 2 ** 30, meminfo(tmp_path, 8 * 2 ** 20), cgroup_v2(tmp_path, 4 * 2 ** 30))
    assert figures['sufficient'] is True


# --- the runtime's command line ----------------------------------------------------------------

def test_runtime_decodes_at_temperature_zero_with_the_fixed_seed_and_fetches_nothing():
    decoding = json.loads((PROPOSER / 'decoding.json').read_text())
    argv = reporter.runtime_command('/opt/llama.cpp/llama-server', Path('/opt/proposer/model'),
                                    {'name': 'a-model'}, decoding, 4)
    assert decoding['temperature'] == 0
    assert isinstance(decoding['seed'], int)
    pairs = dict(zip(argv[1::2], argv[2::2]))
    assert argv[0] == '/opt/llama.cpp/llama-server'
    assert argv[argv.index('--model') + 1] == '/opt/proposer/model/model.gguf'
    assert argv[argv.index('--temp') + 1] == '0'
    assert argv[argv.index('--seed') + 1] == str(decoding['seed'])
    assert argv[argv.index('--ctx-size') + 1] == str(decoding['context_size'])
    assert argv[argv.index('--threads') + 1] == '4'
    assert argv[argv.index('--port') + 1] == str(reporter.RUNTIME_PORT)
    assert argv[argv.index('--parallel') + 1] == '1'
    for flag in ('--offline', '--no-webui', '--no-slots'):
        assert flag in argv
    assert '--tools' not in argv and '--tools' not in pairs


# --- the status route --------------------------------------------------------------------------

def free_port():
    with socket.socket() as s:
        s.bind(('127.0.0.1', 0))
        return s.getsockname()[1]


def get(url):
    try:
        with urllib.request.urlopen(url, timeout=5) as response:
            return response.status, json.load(response)
    except urllib.error.HTTPError as error:
        return error.code, json.load(error)


def test_status_route_answers_the_current_state_and_nothing_else():
    status = reporter.Status(model={'name': 'm'}, runtime={'name': 'llama.cpp'}, decoding={'temperature': 0})
    port = free_port()
    server = reporter.serve(status, port, host='127.0.0.1')
    try:
        code, body = get(f'http://127.0.0.1:{port}/status')
        assert code == 200
        assert body['state'] == 'loading' and body['available'] is False and body['reason'] is None
        status.update(state='unavailable', reason=reporter.INSUFFICIENT_CAPACITY, capacity={'available_bytes': 1})
        code, body = get(f'http://127.0.0.1:{port}/status')
        assert body['reason'] == 'insufficient-capacity' and body['capacity'] == {'available_bytes': 1}
        status.update(state='available', reason=None)
        assert get(f'http://127.0.0.1:{port}/status')[1]['available'] is True
        assert get(f'http://127.0.0.1:{port}/other')[0] == 404
    finally:
        server.shutdown()
        server.server_close()


# --- the supervisor, with a stand-in runtime -----------------------------------------------------

FAKE_RUNTIME = textwrap.dedent('''
    import http.server, sys, time
    argv = sys.argv[1:]
    mode = argv[0]
    port = int(argv[argv.index('--port') + 1]) if '--port' in argv else 0
    if mode == 'fail':
        print('llama_model_load: error loading model: tensor data is not within the file bounds', flush=True)
        sys.exit(1)
    if mode == 'hang':
        time.sleep(60)
        sys.exit(0)
    class Health(http.server.BaseHTTPRequestHandler):
        def do_GET(self):
            self.send_response(200 if self.path == '/health' else 404)
            self.end_headers()
            self.wfile.write(b'{"status":"ok"}')
        def log_message(self, *a):
            pass
    print('server is listening', flush=True)
    http.server.HTTPServer(('127.0.0.1', port), Health).serve_forever()
''')


@pytest.fixture
def fake_runtime(tmp_path):
    path = tmp_path / 'fake_runtime.py'
    path.write_text(FAKE_RUNTIME)
    return path


def new_status():
    return reporter.Status(model={'name': 'm'}, runtime={}, decoding={})


def test_a_model_that_fails_to_load_is_reported_with_the_load_error(fake_runtime):
    status = new_status()
    code = reporter.supervise(status, [sys.executable, str(fake_runtime), 'fail'],
                              f'http://127.0.0.1:{free_port()}/health', load_timeout=30, poll=0.1)
    body = status.snapshot()
    assert code == 1
    assert body['state'] == 'unavailable' and body['available'] is False
    assert body['reason'] == 'model-failed'
    assert 'exited with status 1 while loading' in body['error']
    assert 'tensor data is not within the file bounds' in body['error']


def test_a_runtime_that_cannot_start_is_a_model_failure():
    status = new_status()
    assert reporter.supervise(status, ['/nonexistent/llama-server'], 'http://127.0.0.1:1/health', 5) is None
    assert status.snapshot()['reason'] == 'model-failed'
    assert 'did not start' in status.snapshot()['error']


def test_a_model_that_does_not_load_in_time_is_a_model_failure_and_the_runtime_is_stopped(fake_runtime):
    status = new_status()
    started = []
    reporter.supervise(status, [sys.executable, str(fake_runtime), 'hang'],
                       f'http://127.0.0.1:{free_port()}/health', load_timeout=0.5, poll=0.1,
                       on_start=started.append)
    assert status.snapshot()['reason'] == 'model-failed'
    assert 'did not load within 0.5 seconds' in status.snapshot()['error']
    assert started[0].poll() is not None


def test_a_loaded_model_is_available_until_its_runtime_exits(fake_runtime):
    status = new_status()
    port = free_port()
    started = []
    import threading
    thread = threading.Thread(target=reporter.supervise, daemon=True, args=(
        status, [sys.executable, str(fake_runtime), 'serve', '--port', str(port)],
        f'http://127.0.0.1:{port}/health', 30, 0.1, started.append))
    thread.start()
    deadline = time.monotonic() + 20
    while status.snapshot()['state'] != 'available' and time.monotonic() < deadline:
        time.sleep(0.05)
    assert status.snapshot()['state'] == 'available'
    assert status.snapshot()['reason'] is None
    started[0].kill()
    thread.join(timeout=10)
    body = status.snapshot()
    assert body['state'] == 'unavailable' and body['reason'] == 'model-failed'
    assert 'the runtime exited with status' in body['error']


# --- the container's process, end to end -------------------------------------------------------

def proposer_home(tmp_path, required_bytes):
    home = tmp_path / 'home'
    (home / 'model').mkdir(parents=True)
    (home / 'model' / 'model.json').write_text(json.dumps({
        'name': 'a-model', 'license': 'Apache-2.0', 'publisher': 'a-publisher', 'revision': 'a' * 40,
        'file': 'a-model.gguf', 'sha256': 'b' * 64, 'bytes': 1, 'required_bytes': required_bytes,
    }))
    (home / 'decoding.json').write_text((PROPOSER / 'decoding.json').read_text())
    return home


def start_reporter(tmp_path, home, runtime_argv0, fake_runtime):
    status_port, runtime_port = free_port(), free_port()
    launcher = tmp_path / 'runtime'
    # The reporter starts PROPOSER_RUNTIME with llama-server's arguments; the
    # launcher hands them to the stand-in, which serves /health on --port.
    launcher.write_text(f'#!/bin/sh\nexec {sys.executable} {fake_runtime} {runtime_argv0} "$@"\n')
    launcher.chmod(0o755)
    env = {**os.environ, 'PROPOSER_HOME': str(home), 'PROPOSER_RUNTIME': str(launcher),
           'PROPOSER_STATUS_PORT': str(status_port), 'PROPOSER_RUNTIME_PORT': str(runtime_port),
           'LLAMA_CPP_VERSION': 'v1.1.1', 'LLAMA_CPP_COMMIT': 'c' * 40}
    process = subprocess.Popen([sys.executable, str(PROPOSER / 'reporter.py')], env=env,
                               stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    return process, f'http://127.0.0.1:{status_port}/status'


def settled(url, timeout=20):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        try:
            body = get(url)[1]
            if body['state'] != 'loading':
                return body
        except (urllib.error.URLError, OSError):
            pass
        time.sleep(0.1)
    raise AssertionError(f'{url} did not settle')


def stop(process):
    process.terminate()
    try:
        process.wait(timeout=10)
    except subprocess.TimeoutExpired:
        process.kill()
        process.wait()


def test_the_container_process_reports_insufficient_capacity_with_its_figures_and_starts_no_runtime(
        tmp_path, fake_runtime):
    home = proposer_home(tmp_path, required_bytes=10 ** 18)
    process, url = start_reporter(tmp_path, home, 'serve', fake_runtime)
    try:
        body = settled(url)
        assert body['available'] is False
        assert body['reason'] == 'insufficient-capacity'
        figures = body['capacity']
        assert figures['required_bytes'] == 10 ** 18
        assert figures['available_bytes'] == min(
            figures['host_available_bytes'], figures['limit_bytes'] or figures['host_available_bytes'])
        assert figures['sufficient'] is False
        assert body['model']['name'] == 'a-model' and body['model']['license'] == 'Apache-2.0'
        assert body['runtime'] == {'name': 'llama.cpp', 'version': 'v1.1.1', 'commit': 'c' * 40}
        assert body['decoding']['temperature'] == 0
        # It stays up, answering, while proposal is unavailable.
        time.sleep(0.5)
        assert process.poll() is None
        assert get(url)[1]['reason'] == 'insufficient-capacity'
    finally:
        stop(process)
    assert 'server is listening' not in process.stderr.read()


def test_the_container_process_reports_available_once_the_model_loads(tmp_path, fake_runtime):
    home = proposer_home(tmp_path, required_bytes=1)
    process, url = start_reporter(tmp_path, home, 'serve', fake_runtime)
    try:
        body = settled(url)
        assert body['available'] is True and body['state'] == 'available' and body['reason'] is None
        assert body['capacity']['sufficient'] is True
    finally:
        stop(process)
    assert process.returncode == 0, 'SIGTERM stops the process cleanly'


def test_the_container_process_reports_a_model_that_fails_to_load(tmp_path, fake_runtime):
    home = proposer_home(tmp_path, required_bytes=1)
    process, url = start_reporter(tmp_path, home, 'fail', fake_runtime)
    try:
        body = settled(url)
        assert body['reason'] == 'model-failed'
        assert 'error loading model' in body['error']
        assert process.poll() is None, 'the process stays up to report the failure'
    finally:
        stop(process)
