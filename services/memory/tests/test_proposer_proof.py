"""Gate G0's proof (v7.1 build brief §4): the shortlist, the keep rule the
proof applies (Assertions REQ-04), the fixture run against a stand-in
runtime, the judge's pass rules, the pick, and proof.sh itself, run with a
stand-in ``docker`` so its contract (outputs, exit status, cleanup) is
checked without a daemon. The live proof is the orchestrator's.
"""

import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pytest

from proposer import prove

MEMORY = Path(__file__).resolve().parent.parent
PROPOSER = MEMORY / 'proposer'
FIXTURES = MEMORY / 'tests' / 'fixtures' / 'proposal'
CANDIDATES = prove.read_candidates(PROPOSER / 'candidates.conf')
DECODING = json.loads((PROPOSER / 'decoding.json').read_text())


# --- the shortlist -------------------------------------------------------------------------------

def test_the_shortlist_has_at_least_three_candidates_all_apache_or_mit():
    assert len(CANDIDATES) >= 3
    for entry in CANDIDATES.values():
        assert entry['license'] in ('Apache-2.0', 'MIT'), entry['name']


@pytest.mark.parametrize('name', sorted(CANDIDATES))
def test_each_candidate_is_pinned_by_revision_and_checksum(name):
    entry = CANDIDATES[name]
    assert re.fullmatch(r'[0-9a-f]{40}', entry['revision']), 'a commit, so the file URL is fixed'
    assert re.fullmatch(r'[0-9a-f]{64}', entry['sha256'])
    assert entry['file'].endswith('.gguf')
    assert entry['bytes'] > 0 and entry['required_bytes'] > entry['bytes']
    assert entry['required_bytes'] <= prove.RSS_CEILING_BYTES, 'a requirement above the ceiling could never pass'


@pytest.mark.parametrize('name', sorted(CANDIDATES))
def test_each_candidate_license_text_is_in_source_and_matches_its_pin(name):
    entry = CANDIDATES[name]
    text = (PROPOSER / 'licenses' / f'{name}.txt').read_bytes()
    assert hashlib.sha256(text).hexdigest() == entry['license_sha256']
    assert prove._license_says(text.decode(), entry['license'])


def test_every_license_file_belongs_to_a_candidate():
    assert {p.stem for p in (PROPOSER / 'licenses').glob('*.txt')} == set(CANDIDATES)


def test_the_image_default_model_is_a_candidate_and_every_stage_uses_memorys_base():
    dockerfile = (PROPOSER / 'Dockerfile').read_text()
    default = re.search(r'^ARG MODEL=(\S+)$', dockerfile, re.M).group(1)
    assert default in CANDIDATES
    memory_base = re.search(r'^FROM (\S+)', (MEMORY / 'Dockerfile').read_text(), re.M).group(1)
    stages = re.findall(r'^FROM (\S+)', dockerfile, re.M)
    assert stages and set(stages) == {memory_base}
    proof = (PROPOSER / 'proof.sh').read_text()
    assert f'BASE_IMAGE={memory_base}\n' in proof, "the proof measures growth over Memory's base"


def test_the_runtime_is_pinned_and_built_without_downloads_or_subprocess_tools():
    dockerfile = (PROPOSER / 'Dockerfile').read_text()
    assert 'ARG LLAMA_CPP_VERSION=v1.1.1' in dockerfile
    assert re.search(r'^ARG LLAMA_CPP_COMMIT=[0-9a-f]{40}$', dockerfile, re.M)
    for flag in ('-DLLAMA_USE_PREBUILT_UI=OFF', '-DLLAMA_BUILD_UI=OFF', '-DLLAMA_SUBPROCESS=OFF',
                 '-DLLAMA_OPENSSL=OFF', '-DGGML_NATIVE=OFF', '-DGGML_CPU_ALL_VARIANTS=ON'):
        assert flag in dockerfile
    assert 'fetch-model.sh "$MODEL"' in dockerfile


# --- the keep rule -------------------------------------------------------------------------------

SOURCES, ENTITIES = prove.load_fixture(FIXTURES)
IDENTITIES = {e['identity'] for e in ENTITIES}


def candidate(**overrides):
    base = {
        'text': "The export window matches the archive's retention period of 90 days.",
        'about': ['FEATURE-EXPORT#REQ-01', 'FEATURE-RETENTION#REQ-01'],
        'evidence': [
            {'source': 'export.md', 'start_line': 17, 'end_line': 17,
             'quote': 'An export MUST include every archived session that ended in the last 90 days.'},
            {'source': 'retention.md', 'start_line': 17, 'end_line': 17,
             'quote': 'keep every archived session for 90 days after the session ends'},
        ],
    }
    base.update(overrides)
    return base


def evidence(**overrides):
    piece = {'source': 'retention.md', 'start_line': 17, 'end_line': 17, 'quote': 'for 90 days'}
    piece.update(overrides)
    return [piece]


def test_a_candidate_whose_evidence_resolves_and_quotes_its_lines_is_kept():
    assert prove.check(candidate(), SOURCES, IDENTITIES) is None


def test_a_quote_that_runs_across_a_wrapped_line_is_kept():
    # retention.md lines 20-21: "...record the\ndeletion with its time."
    assert SOURCES['retention.md'][19].endswith('record the')
    piece = evidence(start_line=20, end_line=21, quote='delete the session and record the deletion with its time')
    assert prove.check(candidate(evidence=piece), SOURCES, IDENTITIES) is None


@pytest.mark.parametrize('piece', [
    evidence(source='unnamed.md'),
    evidence(start_line=0, end_line=1),
    evidence(start_line=27, end_line=40),
    evidence(start_line=18, end_line=17),
    evidence(start_line='17'),
])
def test_evidence_outside_the_named_sources_is_unresolved(piece):
    assert prove.check(candidate(evidence=piece), SOURCES, IDENTITIES) == 'evidence-unresolved'


@pytest.mark.parametrize('quote', [
    'keep every archived session for 30 days',      # not the text
    '17: The archive MUST keep',                    # with the line number
    'An export MUST include every archived session',  # the other document's line
    '   ',
])
def test_a_quote_absent_from_its_cited_lines_is_a_mismatch(quote):
    assert prove.check(candidate(evidence=evidence(quote=quote)), SOURCES, IDENTITIES) == 'quote-mismatch'


def test_an_entity_the_sources_do_not_define_is_unknown():
    assert prove.check(candidate(about=['FEATURE-EXPORT#REQ-09']), SOURCES, IDENTITIES) == 'unknown-entity'


def test_evidence_is_checked_before_entities():
    assert prove.check(candidate(about=['nowhere#X'], evidence=evidence(quote='absent')), SOURCES,
                       IDENTITIES) == 'quote-mismatch'


@pytest.mark.parametrize('bad', [
    'a string', candidate(text=''), candidate(about=[]), candidate(evidence=[]), candidate(evidence=['x']),
])
def test_a_candidate_without_the_fields_req_04_names_is_malformed(bad):
    assert prove.check(bad, SOURCES, IDENTITIES) == 'malformed'


def test_the_keep_rule_sorts_an_answer_into_kept_and_dropped_with_reasons():
    answer = json.dumps({'candidates': [candidate(), candidate(about=['x#1'])]})
    result = prove.apply_keep_rule(answer, SOURCES, ENTITIES)
    assert result['kept'] == [candidate()]
    assert result['dropped'] == [{'candidate': candidate(about=['x#1']), 'reason': 'unknown-entity'}]
    assert result['parse_error'] is None


@pytest.mark.parametrize('raw', ['not json', '{"other": []}', '{"candidates": "x"}'])
def test_an_answer_that_is_not_the_schema_keeps_nothing_and_says_why(raw):
    result = prove.apply_keep_rule(raw, SOURCES, ENTITIES)
    assert result['kept'] == [] and result['parse_error']


# --- the fixture run, against a stand-in runtime ---------------------------------------------------

class StubRuntime:
    """Answers the runtime's chat completion route with a fixed message,
    and keeps the requests it was sent."""

    def __init__(self, content):
        self.requests = []
        stub = self

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
                stub.requests.append((self.path, body))
                data = json.dumps({'choices': [{'message': {'role': 'assistant', 'content': content}}]}).encode()
                self.send_response(200)
                self.send_header('Content-Type', 'application/json')
                self.send_header('Content-Length', str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            def log_message(self, *args):
                pass

        self.server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.url = f'http://127.0.0.1:{self.server.server_address[1]}'

    def close(self):
        self.server.shutdown()
        self.server.server_close()


@pytest.fixture
def proof_dir(tmp_path):
    """The directory proof.sh copies into the container: prove.py's inputs
    and the fixture."""
    target = tmp_path / 'proof'
    (target / 'fixtures').mkdir(parents=True)
    for name in ('prompt.txt', 'candidates.schema.json', 'decoding.json'):
        (target / name).write_text((PROPOSER / name).read_text())
    for path in FIXTURES.iterdir():
        (target / 'fixtures' / path.name).write_text(path.read_text())
    return target


def test_the_fixture_run_sends_both_documents_numbered_with_their_entities_and_deterministic_decoding(proof_dir):
    stub = StubRuntime(json.dumps({'candidates': [candidate(), candidate(evidence=evidence(quote='nope'))]}))
    try:
        result = prove.run_fixture(proof_dir, stub.url, timeout=30)
    finally:
        stub.close()
    path, body = stub.requests[0]
    assert path == '/v1/chat/completions'
    assert body['temperature'] == 0 and body['seed'] == DECODING['seed']
    assert body['max_tokens'] == DECODING['max_tokens']
    schema = json.loads((PROPOSER / 'candidates.schema.json').read_text())
    schema.pop('$comment')
    assert body['response_format'] == {'type': 'json_schema', 'json_schema': {'name': 'candidates', 'schema': schema}}
    prompt = body['messages'][0]['content']
    assert 'Source: retention.md\n1: # Session Retention' in prompt
    assert 'Source: export.md\n1: # Session Export' in prompt
    assert '17: An export MUST include every archived session that ended in the last 90 days.' in prompt
    assert '- FEATURE-RETENTION#REQ-03 — Legal hold' in prompt
    assert '$' not in prompt.replace('$ref', ''), 'every placeholder is filled'
    assert len(result['kept']) == 1
    assert result['dropped'][0]['reason'] == 'quote-mismatch'
    assert result['decoding'] == DECODING
    assert result['sources'] == ['retention.md', 'export.md']
    assert result['request_error'] is None and result['run_seconds'] >= 0


def test_a_fixture_run_whose_runtime_does_not_answer_records_the_error(proof_dir):
    result = prove.run_fixture(proof_dir, 'http://127.0.0.1:1', timeout=5)
    assert result['kept'] == [] and result['request_error']


# --- measurements --------------------------------------------------------------------------------

def test_resident_memory_sums_every_process_but_the_measuring_one(tmp_path):
    proc = tmp_path / 'proc'
    for pid, rss, hwm in ((1, 100, 150), (7, 4000, 6000), (99, 50, 50)):
        (proc / str(pid)).mkdir(parents=True)
        (proc / str(pid) / 'comm').write_text(f'p{pid}\n')
        (proc / str(pid) / 'status').write_text(f'Name: p{pid}\nVmHWM:\t{hwm} kB\nVmRSS:\t{rss} kB\n')
    (proc / 'self').mkdir()
    cgroup = tmp_path / 'cgroup'
    cgroup.mkdir()
    (cgroup / 'memory.current').write_text('5000\n')
    (cgroup / 'memory.peak').write_text('9000\n')
    figures = prove.resident_memory(proc, cgroup, exclude=99)
    assert figures['rss_bytes'] == 4100 * 1024
    assert figures['hwm_bytes'] == 6150 * 1024
    assert figures['cgroup_current_bytes'] == 5000 and figures['cgroup_peak_bytes'] == 9000
    assert {p['pid'] for p in figures['processes']} == {1, 7}


# --- the judge and the pick ----------------------------------------------------------------------

NAME = 'qwen3-4b-instruct-2507'
GIB = 2 ** 30


# What proof.sh's measure() writes for Memory's base: its layer digests,
# oldest first, and each history step's unpacked size, newest first.
BASE_LAYERS = ['sha256:' + 'a' * 64, 'sha256:' + 'b' * 64]
BASE_HISTORY = [0, 30_000_000, 0, 100_000_000]
BASE = sum(BASE_HISTORY)


def work_dir(tmp_path, *, name=NAME, image_added=3 * GIB, license_text=None, status='available',
             rss_start=4 * GIB, rss_peak=5 * GIB, kept=1, built=True, oom=False, run=True, image_layers=None,
             measured=True):
    work = tmp_path / 'work' / name
    work.mkdir(parents=True)
    (work / 'base_layers').write_text(''.join(f'{layer}\n' for layer in BASE_LAYERS))
    (work / 'base_history').write_text(''.join(f'{size}\n' for size in BASE_HISTORY))
    if not built:
        (work / 'build.log').write_text('step 1\nERROR: failed to fetch the model\n')
        return work
    if image_layers is None:
        image_layers = BASE_LAYERS + ['sha256:' + 'c' * 64]
    (work / 'image_layers').write_text(''.join(f'{layer}\n' for layer in image_layers))
    (work / 'image_history').write_text(''.join(f'{size}\n' for size in [0, image_added] + BASE_HISTORY)
                                        if measured else '')
    if license_text is None:
        license_text = (PROPOSER / 'licenses' / f'{name}.txt').read_bytes()
    if license_text:
        (work / 'license.txt').write_bytes(license_text)
    body = {'state': status, 'reason': None if status == 'available' else 'model-failed',
            'error': None if status == 'available' else 'error loading model',
            'runtime': {'name': 'llama.cpp', 'version': 'v1.1.1'}}
    (work / 'status.json').write_text(json.dumps(body))
    (work / 'oom').write_text('true\n' if oom else 'false\n')
    if status != 'available':
        return work
    (work / 'rss_start.json').write_text(json.dumps({'rss_bytes': rss_start, 'hwm_bytes': rss_start}))
    (work / 'rss_peak.json').write_text(json.dumps({'rss_bytes': rss_start, 'hwm_bytes': rss_peak,
                                                    'cgroup_peak_bytes': rss_peak + 1}))
    if run:
        (work / 'run.json').write_text(json.dumps({
            'kept': [candidate()] * kept, 'dropped': [], 'raw_output': '{}', 'run_seconds': 61.5,
            'request_error': None, 'parse_error': None, 'decoding': DECODING}))
    return work


def judged(tmp_path, **kwargs):
    name = kwargs.get('name', NAME)
    return prove.judge(CANDIDATES[name], work_dir(tmp_path, **kwargs), DECODING)


def test_a_candidate_within_every_rule_passes_with_its_figures(tmp_path):
    result = judged(tmp_path)
    assert result['pass'] is True and result['reasons'] == []
    assert result['license'] == 'Apache-2.0'
    assert result['license_file_in_image'] is True and result['license_matches_pinned'] is True
    assert result['model_file'] == CANDIDATES[NAME]['file']
    assert result['model_sha256'] == CANDIDATES[NAME]['sha256']
    assert result['rss_start_bytes'] == 4 * GIB and result['rss_peak_bytes'] == 5 * GIB
    assert result['image_added_over_base_bytes'] == 3 * GIB
    assert result['image_size_bytes'] == BASE + 3 * GIB and result['base_image_size_bytes'] == BASE
    assert result['image_size_method'] == prove.IMAGE_SIZE_METHOD
    assert result['kept_candidates'] == 1 and result['run_seconds'] == 61.5
    assert result['decoding']['temperature'] == 0 and result['decoding']['seed'] == DECODING['seed']
    assert result['runtime']['version'] == 'v1.1.1'


@pytest.mark.parametrize('kwargs, reason', [
    ({'built': False}, 'the image did not build: step 1\nERROR: failed to fetch the model'),
    ({'image_added': 6 * 10 ** 9 + 1}, 'the image adds'),
    ({'image_layers': ['sha256:' + 'f' * 64, 'sha256:' + 'c' * 64]}, "does not start with its base's layers"),
    ({'measured': False}, 'the image size was not measured'),
    ({'license_text': b''}, 'the image holds no license file'),
    ({'license_text': b'Apache License\nVersion 2.0\nedited'}, 'does not match its pinned SHA-256'),
    ({'status': 'unavailable'}, 'the model was not available'),
    ({'rss_start': 8 * 10 ** 9 + 1, 'rss_peak': 8 * 10 ** 9 + 1}, 'resident memory at start is'),
    ({'rss_peak': 8 * 10 ** 9 + 1}, 'resident memory at peak is'),
    ({'kept': 0}, 'the keep rule kept no candidate'),
    ({'run': False}, 'the proposal run produced no result'),
    ({'oom': True}, 'killed for exceeding its memory limit'),
])
def test_a_candidate_outside_a_rule_fails_and_says_which(tmp_path, kwargs, reason):
    result = judged(tmp_path, **kwargs)
    assert result['pass'] is False
    assert any(reason in r for r in result['reasons']), result['reasons']


def test_the_added_size_is_the_unpacked_size_of_the_candidates_own_layers(tmp_path):
    # Qwen3's model file is 2,497,281,120 bytes and the Dockerfile copies it
    # once; the containerd store's .Size read about twice that. The judge
    # sums the unpacked history sizes, so the figure is the layer's own size.
    result = judged(tmp_path, image_added=2_497_281_120)
    assert result['image_added_over_base_bytes'] == 2_497_281_120
    assert result['image_size_bytes'] - result['base_image_size_bytes'] == 2_497_281_120


def test_a_base_whose_size_was_not_measured_fails(tmp_path):
    work = work_dir(tmp_path)
    (work / 'base_history').unlink()
    result = prove.judge(CANDIDATES[NAME], work, DECODING)
    assert result['pass'] is False and result['image_added_over_base_bytes'] is None
    assert 'the base image size was not measured' in result['reasons']


def test_a_license_outside_apache_and_mit_fails(tmp_path):
    entry = dict(CANDIDATES[NAME], license='LicenseRef-research-only')
    result = prove.judge(entry, work_dir(tmp_path), DECODING)
    assert result['pass'] is False
    assert any('is not Apache-2.0 or MIT' in r for r in result['reasons'])


def result_for(name, passed, kept, peak):
    return {'name': name, 'pass': passed, 'kept_candidates': kept, 'rss_peak_bytes': peak}


def test_the_pick_is_the_most_kept_then_the_smaller_memory():
    results = [result_for('a', True, 2, 7 * GIB), result_for('b', True, 3, 7 * GIB),
               result_for('c', True, 3, 5 * GIB), result_for('d', False, 9, GIB)]
    assert prove.pick(results) == 'c'
    assert prove.pick([result_for('d', False, 9, GIB)]) is None
    assert prove.pick([]) is None


# --- proof.sh, with a stand-in docker -------------------------------------------------------------

FAKE_DOCKER = r'''#!/usr/bin/env python3
"""A stand-in docker for proof.sh: logs every call, answers what the proof
asks, and runs prove.py's judge and summary for real with the host's Python,
mapping the bind mounts."""
import json, os, subprocess, sys
args = sys.argv[1:]
with open(os.environ['FAKE_DOCKER_LOG'], 'a') as log:
    log.write(json.dumps(args) + '\n')
fail_build = os.environ.get('FAKE_DOCKER_FAIL_BUILD', '').split()
cmd = args[0]
if cmd == 'info':
    sys.exit(0)
if cmd == 'system':
    print('Images|0B\nContainers|0B\nLocal Volumes|0B\nBuild Cache|0B'); sys.exit(0)
ref = args[-1]
base = ref.startswith('python:')
if cmd == 'image' and args[1] == 'inspect':
    if '-f' in args:
        template = args[args.index('-f') + 1]
        if template == '{{.Size}}':
            # As the containerd image store reports it: every layer counted
            # twice, compressed blob and unpacked snapshot.
            print(2 * (130000000 if base else 130000000 + 3 * 2 ** 30))
        elif template == '{{range .RootFS.Layers}}{{println .}}{{end}}':
            print('sha256:base1\nsha256:base2' if base else 'sha256:base1\nsha256:base2\nsha256:model')
        else:
            print('unexpected template ' + template, file=sys.stderr); sys.exit(1)
    sys.exit(0)
if cmd == 'history':
    assert '--human=false' in args and args[args.index('--format') + 1] == '{{.Size}}'
    print('0\n30000000\n100000000' if base else f'0\n{3 * 2 ** 30}\n0\n30000000\n100000000')
    sys.exit(0)
if cmd == 'pull':
    sys.exit(0)
if cmd == 'build':
    model = args[args.index('--build-arg') + 1].split('=', 1)[1]
    if model in fail_build:
        print('ERROR: the model did not fetch'); sys.exit(1)
    sys.exit(0)
if cmd == 'exec':
    rest = ' '.join(args[2:])
    if 'cat /opt/proposer/model/LICENSE' in rest:
        licenses = os.environ['FAKE_LICENSE_DIR']
        for file in os.listdir(licenses):
            if args[1].startswith('vertair-proposer-proof-' + file[:-len('.txt')] + '-g0-'):
                sys.stdout.write(open(os.path.join(licenses, file)).read())
    elif 'prove.py wait' in rest:
        print(json.dumps({'state': 'available', 'reason': None, 'runtime': {'name': 'llama.cpp'}}))
    elif 'prove.py rss' in rest:
        print(json.dumps({'rss_bytes': 3 * 2 ** 30, 'hwm_bytes': 4 * 2 ** 30}))
    elif 'prove.py run' in rest:
        print(json.dumps({'kept': [{'text': 't'}], 'dropped': [], 'raw_output': '{}', 'run_seconds': 12.0,
                          'request_error': None, 'parse_error': None}))
    sys.exit(0)
if cmd == 'run' and '-d' in args:
    print('c0ffee'); sys.exit(0)
if cmd == 'run' and '--rm' in args:
    mounts = {}
    for i, a in enumerate(args):
        if a == '-v':
            host, inside = args[i + 1].split(':')[:2]
            mounts[inside] = host
    start = args.index('python')
    def mapped(a):
        for inside, host in mounts.items():
            if a == inside or a.startswith(inside + '/'):
                return host + a[len(inside):]
        return a
    sys.exit(subprocess.call([sys.executable] + [mapped(a) for a in args[start + 1:]]))
if cmd == 'inspect':
    print('false'); sys.exit(0)
if cmd in ('ps', 'images', 'volume'):
    if cmd == 'ps' or cmd == 'images':
        print('id1')
    sys.exit(0)
sys.exit(0)
'''


@pytest.fixture
def fake_docker(tmp_path):
    bin_dir = tmp_path / 'bin'
    bin_dir.mkdir()
    docker = bin_dir / 'docker'
    docker.write_text(FAKE_DOCKER)
    docker.chmod(0o755)
    return bin_dir


def run_proof(tmp_path, bin_dir, candidates, extra_env=None):
    log = tmp_path / 'docker.log'
    out = tmp_path / 'out'
    env = {**os.environ, 'PATH': f'{bin_dir}:{os.environ["PATH"]}', 'FAKE_DOCKER_LOG': str(log),
           'FAKE_LICENSE_DIR': str(PROPOSER / 'licenses'), 'PROOF_CANDIDATES': candidates, **(extra_env or {})}
    result = subprocess.run(['bash', str(PROPOSER / 'proof.sh'), str(out)], env=env, capture_output=True,
                            text=True, timeout=120)
    calls = [json.loads(line) for line in log.read_text().splitlines()] if log.exists() else []
    return result, out, calls


def test_proof_sh_writes_each_candidate_and_the_summary_and_removes_what_it_made(tmp_path, fake_docker):
    names = ['qwen3-4b-instruct-2507', 'phi-4-mini-instruct']
    result, out, calls = run_proof(tmp_path, fake_docker, ' '.join(names))
    assert result.returncode == 0, result.stderr

    summary = json.loads((out / 'summary.json').read_text())
    assert [c['name'] for c in summary['candidates']] == names
    # Both keep one candidate with the same peak memory: the name breaks the tie.
    assert summary['pick'] == 'phi-4-mini-instruct'
    assert summary['rules']['rss_ceiling_bytes'] == 8 * 10 ** 9
    assert summary['run']['cpus'] == 4 and summary['run']['memory'] == '8g'
    for name in names:
        one = json.loads((out / f'{name}.json').read_text())
        assert one['pass'] is True, one['reasons']
        for key in ('name', 'pass', 'reasons', 'license', 'license_file_in_image', 'model_file', 'model_sha256',
                    'rss_start_bytes', 'rss_peak_bytes', 'image_size_bytes', 'image_added_over_base_bytes',
                    'kept_candidates', 'run_seconds', 'decoding'):
            assert key in one, key
        # The stand-in reports .Size doubled, as the containerd store does;
        # read from it, the 3 GiB model layer would add over 6 GB and fail.
        assert one['image_added_over_base_bytes'] == 3 * 2 ** 30
        assert one['base_image_size_bytes'] == 130_000_000
        assert one['image_size_bytes'] == 130_000_000 + 3 * 2 ** 30
        assert one['image_size_method'] == prove.IMAGE_SIZE_METHOD
        assert one['kept_candidates'] == 1
        assert one['decoding']['temperature'] == 0

    assert not any('{{.Size}}' in c for c in calls if c[:2] == ['image', 'inspect'])
    assert sum(1 for c in calls if c[0] == 'history') == 1 + len(names)

    builds = [c for c in calls if c[0] == 'build']
    assert [c[c.index('--build-arg') + 1] for c in builds] == [f'MODEL={n}' for n in names]
    label = next(c[c.index('--label') + 1] for c in builds)
    runs = [c for c in calls if c[0] == 'run' and '-d' in c]
    for run in runs:
        for flag, value in (('--cpus', '4'), ('--memory', '8g'), ('--memory-swap', '8g'), ('--network', 'none'),
                            ('--label', label)):
            assert run[run.index(flag) + 1] == value
    # Each candidate's container and image are removed as it finishes, and
    # everything under the run's label once more on exit.
    assert sum(1 for c in calls if c[:2] == ['rm', '-fv']) >= len(names)
    assert sum(1 for c in calls if c[:2] == ['rmi', '-f']) >= len(names)
    assert ['ps', '-aq', '--filter', f'label={label}'] in calls
    assert ['images', '-q', '--filter', f'label={label}'] in calls
    assert ['volume', 'ls', '-q', '--filter', f'label={label}'] in calls
    assert ['builder', 'prune', '-af'] in calls, 'the daemon had no build cache, so the run leaves none'


def test_proof_sh_judges_a_candidate_that_does_not_build_and_still_exits_zero(tmp_path, fake_docker):
    result, out, _ = run_proof(tmp_path, fake_docker, 'granite-3.3-8b-instruct',
                               extra_env={'FAKE_DOCKER_FAIL_BUILD': 'granite-3.3-8b-instruct'})
    assert result.returncode == 0, result.stderr
    one = json.loads((out / 'granite-3.3-8b-instruct.json').read_text())
    assert one['pass'] is False and one['reasons'][0].startswith('the image did not build')
    assert json.loads((out / 'summary.json').read_text())['pick'] is None


def test_proof_sh_refuses_an_unknown_candidate_as_a_usage_error(tmp_path, fake_docker):
    result, out, calls = run_proof(tmp_path, fake_docker, 'no-such-model')
    assert result.returncode == 2
    assert 'not a candidate' in result.stderr
    assert not any(c[0] == 'build' for c in calls)


def test_proof_sh_without_docker_is_a_harness_failure(tmp_path):
    bin_dir = tmp_path / 'bin'
    bin_dir.mkdir()
    for tool in ('dirname', 'mkdir'):
        (bin_dir / tool).symlink_to(shutil.which(tool))
    env = {**os.environ, 'PATH': str(bin_dir)}
    result = subprocess.run(['/bin/bash', str(PROPOSER / 'proof.sh'), str(tmp_path / 'out')], env=env,
                            capture_output=True, text=True, timeout=30)
    assert result.returncode == 1
    assert 'harness failure' in result.stderr
