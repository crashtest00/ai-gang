"""Gate G0's runner: the parts of proof.sh that are not Docker calls.

proof.sh builds and runs each shortlisted candidate (candidates.conf) and
collects what it measured into a work directory per candidate. The
subcommands here are run by proof.sh, each in a container, with the standard
library only:

- ``wait``, ``rss`` and ``run`` run inside the candidate's container: wait for
  the status reporter to settle, read the container's resident memory, and
  run one proposal over REQ-04's two fixture documents;
- ``judge`` turns one candidate's work directory into ``<name>.json``, with
  its pass or fail and the reasons, by the build brief's gate G0 rules;
- ``summarize`` writes ``summary.json`` and the pick.

The keep rule (``check``) is a minimal, self-contained reading of Assertions
REQ-04 for this proof only: a candidate is kept when every piece of its
evidence names one of the two fixture documents and a line range inside it,
its quote occurs in those lines, and every entity it is about is one the
fixture's documents define. Memory's proposal call (track 7) implements
REQ-04 and REQ-06 itself; this one decides nothing in production.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path
from string import Template

ALLOWED_LICENSES = ('Apache-2.0', 'MIT')
# Assertions REQ-05's ceilings, read in decimal units, the stricter reading.
RSS_CEILING_BYTES = 8 * 10 ** 9
IMAGE_ADDED_CEILING_BYTES = 6 * 10 ** 9

EVIDENCE_UNRESOLVED = 'evidence-unresolved'
QUOTE_MISMATCH = 'quote-mismatch'
UNKNOWN_ENTITY = 'unknown-entity'
# Not one of REQ-06's reasons: a candidate without the fields REQ-04 names.
MALFORMED = 'malformed'

_SPACE = re.compile(r'\s+')

CONF_FIELDS = ('name', 'license', 'source', 'file', 'sha256', 'bytes', 'license_source', 'license_sha256',
               'required_bytes')


# --- the shortlist -------------------------------------------------------------------------

def read_candidates(conf: Path) -> dict[str, dict]:
    out = {}
    for line in conf.read_text().splitlines():
        if not line.strip() or line.startswith('#'):
            continue
        entry = dict(zip(CONF_FIELDS, line.split('|')))
        entry['publisher'], _, entry['revision'] = entry.pop('source').partition('@')
        entry['bytes'] = int(entry['bytes'])
        entry['required_bytes'] = int(entry['required_bytes'])
        out[entry['name']] = entry
    return out


# --- the fixture, the prompt and the keep rule -------------------------------------------------

def load_fixture(fixtures: Path) -> tuple[dict[str, list[str]], list[dict]]:
    """REQ-04's two documents by name, as lines, and the entities they define."""
    manifest = json.loads((fixtures / 'sources.json').read_text())
    sources, entities = {}, []
    for source in manifest['sources']:
        sources[source['name']] = (fixtures / source['name']).read_text().split('\n')
        entities.extend(source['entities'])
    return sources, entities


def render_prompt(template: str, sources: dict[str, list[str]], entities: list[dict]) -> str:
    """The prompt template with the sources' text, numbered from 1, and the
    entities derived from them (REQ-04)."""
    listed = '\n'.join(f'- {e["identity"]} — {e["title"]}' for e in entities)
    blocks = []
    for name, lines in sources.items():
        numbered = '\n'.join(f'{n}: {text}' for n, text in enumerate(lines, start=1))
        blocks.append(f'Source: {name}\n{numbered}')
    return Template(template).substitute(entities=listed, sources='\n\n'.join(blocks))


def _flat(text: str) -> str:
    return _SPACE.sub(' ', text).strip()


def check(candidate, sources: dict[str, list[str]], identities: set[str]) -> str | None:
    """None when the keep rule keeps the candidate, else the reason it is
    dropped. Evidence is checked before entities, each piece in order."""
    if not isinstance(candidate, dict):
        return MALFORMED
    text, about, evidence = candidate.get('text'), candidate.get('about'), candidate.get('evidence')
    if not isinstance(text, str) or not text.strip() or not isinstance(about, list) or not about \
            or not isinstance(evidence, list) or not evidence:
        return MALFORMED
    for piece in evidence:
        if not isinstance(piece, dict):
            return MALFORMED
        lines = sources.get(piece.get('source'))
        start, end = piece.get('start_line'), piece.get('end_line')
        if lines is None or not isinstance(start, int) or not isinstance(end, int) \
                or not 1 <= start <= end <= len(lines):
            return EVIDENCE_UNRESOLVED
        quote = piece.get('quote')
        # Whitespace is compared collapsed, so a quote that runs across a
        # wrapped line still matches; every other character must be there.
        if not isinstance(quote, str) or not _flat(quote) or _flat(quote) not in _flat('\n'.join(lines[start - 1:end])):
            return QUOTE_MISMATCH
    if any(entity not in identities for entity in about):
        return UNKNOWN_ENTITY
    return None


def apply_keep_rule(raw: str, sources: dict[str, list[str]], entities: list[dict]) -> dict:
    identities = {e['identity'] for e in entities}
    try:
        candidates = json.loads(raw)['candidates']
        if not isinstance(candidates, list):
            raise TypeError('candidates is not a list')
    except (ValueError, KeyError, TypeError) as error:
        return {'kept': [], 'dropped': [], 'parse_error': f'{type(error).__name__}: {error}'}
    kept, dropped = [], []
    for candidate in candidates:
        reason = check(candidate, sources, identities)
        if reason is None:
            kept.append(candidate)
        else:
            dropped.append({'candidate': candidate, 'reason': reason})
    return {'kept': kept, 'dropped': dropped, 'parse_error': None}


def propose(runtime_url: str, prompt: str, schema: dict, decoding: dict, timeout: float) -> str:
    """One request to the runtime's chat completion route, its output
    constrained to the schema, decoded at temperature 0 with the fixed seed."""
    body = {
        'messages': [{'role': 'user', 'content': prompt}],
        'temperature': decoding['temperature'],
        'seed': decoding['seed'],
        'max_tokens': decoding['max_tokens'],
        'response_format': {'type': 'json_schema', 'json_schema': {'name': 'candidates', 'schema': schema}},
    }
    request = urllib.request.Request(f'{runtime_url}/v1/chat/completions', data=json.dumps(body).encode(),
                                     headers={'Content-Type': 'application/json'})
    with urllib.request.urlopen(request, timeout=timeout) as response:
        answer = json.load(response)
    return answer['choices'][0]['message']['content']


# --- measurements inside the container ---------------------------------------------------------

def _status_kib(path: Path, key: str) -> int:
    for line in path.read_text().splitlines():
        if line.startswith(key + ':'):
            return int(line.split()[1]) * 1024
    return 0


def resident_memory(proc: Path = Path('/proc'), cgroup: Path = Path('/sys/fs/cgroup'),
                    exclude: int | None = None) -> dict:
    """The container's resident memory now (VmRSS) and at its peak (VmHWM),
    summed over its processes except this one, plus the cgroup's own
    figures where the kernel has them."""
    rss = hwm = 0
    processes = []
    for entry in proc.iterdir():
        if not entry.name.isdigit() or int(entry.name) == exclude:
            continue
        try:
            name = (entry / 'comm').read_text().strip()
            now, peak = _status_kib(entry / 'status', 'VmRSS'), _status_kib(entry / 'status', 'VmHWM')
        except OSError:
            continue
        rss += now
        hwm += peak
        processes.append({'pid': int(entry.name), 'name': name, 'rss_bytes': now, 'hwm_bytes': peak})

    def read(*names):
        for name in names:
            path = cgroup / name
            if path.exists():
                return int(path.read_text().strip())
        return None

    return {
        'rss_bytes': rss, 'hwm_bytes': hwm, 'processes': processes,
        'cgroup_current_bytes': read('memory.current', 'memory/memory.usage_in_bytes'),
        'cgroup_peak_bytes': read('memory.peak', 'memory/memory.max_usage_in_bytes'),
    }


def wait_for_status(url: str, timeout: float, poll: float = 2.0) -> dict:
    """The reporter's status once it leaves ``loading``, or its last answer."""
    deadline = time.monotonic() + timeout
    last = {'state': 'unreachable', 'error': f'no answer from {url}'}
    while True:
        try:
            with urllib.request.urlopen(url, timeout=5) as response:
                last = json.load(response)
            if last.get('state') != 'loading':
                return last
        except (urllib.error.URLError, OSError, ValueError) as error:
            last = {'state': 'unreachable', 'error': f'{url}: {error}'}
        if time.monotonic() > deadline:
            last['timed_out'] = True
            return last
        time.sleep(poll)


def run_fixture(proof_dir: Path, runtime_url: str, timeout: float) -> dict:
    sources, entities = load_fixture(proof_dir / 'fixtures')
    decoding = json.loads((proof_dir / 'decoding.json').read_text())
    schema = json.loads((proof_dir / 'candidates.schema.json').read_text())
    schema.pop('$comment', None)
    prompt = render_prompt((proof_dir / 'prompt.txt').read_text(), sources, entities)
    started = time.monotonic()
    try:
        raw = propose(runtime_url, prompt, schema, decoding, timeout)
        error = None
    except (urllib.error.URLError, OSError, ValueError, KeyError, IndexError) as failure:
        raw, error = '', f'{type(failure).__name__}: {failure}'
    seconds = time.monotonic() - started
    result = apply_keep_rule(raw, sources, entities) if error is None else \
        {'kept': [], 'dropped': [], 'parse_error': None}
    result.update(raw_output=raw, request_error=error, run_seconds=round(seconds, 1), decoding=decoding,
                  sources=list(sources))
    return result


# --- judging and the pick ----------------------------------------------------------------------

def _json(path: Path):
    try:
        return json.loads(path.read_text())
    except (OSError, ValueError):
        return None


IMAGE_SIZE_METHOD = ('unpacked layer sizes from docker history, summed; added = image minus base, '
                     'with the base layers the first layers of the image')


def _image_size(work: Path, prefix: str):
    """An image's measurement from proof.sh's measure(): its layer digests,
    oldest first, and the unpacked size of each history step. Returns
    (layers, unpacked bytes), or None when either file is missing, empty or
    unreadable. Not `docker image inspect`'s .Size, which under the containerd
    image store counts each layer's compressed blob as well as its unpacked
    snapshot."""
    try:
        layers = (work / f'{prefix}_layers').read_text().split()
        sizes = [int(line) for line in (work / f'{prefix}_history').read_text().split()]
    except (OSError, ValueError):
        return None
    if not layers or not sizes or any(size < 0 for size in sizes):
        return None
    return layers, sum(sizes)


def _license_says(text: str, spdx: str) -> bool:
    if spdx == 'Apache-2.0':
        return 'Apache License' in text and 'Version 2.0' in text
    if spdx == 'MIT':
        return 'MIT License' in text or 'Permission is hereby granted, free of charge' in text
    return False


def _tail(path: Path, lines: int = 20) -> str:
    try:
        return '\n'.join(path.read_text(errors='replace').splitlines()[-lines:])
    except OSError:
        return ''


def judge(entry: dict, work: Path, decoding: dict) -> dict:
    """One candidate's result, by the build brief's gate G0 rules: its license
    is Apache-2.0 or MIT and in the image; its resident memory at start and
    at peak is at most 8 GB; its image adds at most 6 GB over its base; and
    one run over REQ-04's two fixture documents keeps at least one
    candidate."""
    reasons = []
    result = {
        'name': entry['name'], 'pass': False, 'reasons': reasons,
        'license': entry['license'], 'license_file_in_image': False, 'license_matches_pinned': False,
        'model_file': entry['file'], 'model_sha256': entry['sha256'], 'model_bytes': entry['bytes'],
        'model_publisher': entry['publisher'], 'model_revision': entry['revision'],
        'required_bytes_recorded': entry['required_bytes'],
        'rss_start_bytes': None, 'rss_peak_bytes': None, 'cgroup_peak_bytes': None,
        'image_size_bytes': None, 'base_image_size_bytes': None,
        'image_added_over_base_bytes': None, 'image_size_method': IMAGE_SIZE_METHOD,
        'kept_candidates': 0, 'dropped_candidates': 0, 'kept': [], 'dropped': [], 'raw_output': None,
        'run_seconds': None, 'decoding': decoding, 'runtime': None, 'status': None, 'oom_killed': None,
    }

    if entry['license'] not in ALLOWED_LICENSES:
        reasons.append(f'license {entry["license"]} is not Apache-2.0 or MIT')

    base = _image_size(work, 'base')
    if base is not None:
        result['base_image_size_bytes'] = base[1]
    if not (work / 'image_layers').exists() and not (work / 'image_history').exists():
        reasons.append('the image did not build: ' + (_tail(work / 'build.log') or 'no build log'))
        return result
    image = _image_size(work, 'image')
    if image is not None:
        result['image_size_bytes'] = image[1]
    if image is None:
        reasons.append('the image size was not measured')
    elif base is None:
        reasons.append('the base image size was not measured')
    elif image[0][:len(base[0])] != base[0]:
        reasons.append('the image does not start with its base\'s layers, so what it adds cannot be measured')
    else:
        added = image[1] - base[1]
        result['image_added_over_base_bytes'] = added
        if added > IMAGE_ADDED_CEILING_BYTES:
            reasons.append(f'the image adds {added} bytes over its base, above {IMAGE_ADDED_CEILING_BYTES}')

    license_path = work / 'license.txt'
    if license_path.exists() and license_path.stat().st_size > 0:
        result['license_file_in_image'] = True
        text = license_path.read_bytes()
        result['license_matches_pinned'] = hashlib.sha256(text).hexdigest() == entry['license_sha256']
        if not result['license_matches_pinned']:
            reasons.append('the license file in the image does not match its pinned SHA-256')
        if not _license_says(text.decode(errors='replace'), entry['license']):
            reasons.append(f'the license file in the image is not {entry["license"]} text')
    else:
        reasons.append('the image holds no license file beside the weights')

    status = _json(work / 'status.json')
    result['status'] = status
    if status:
        result['runtime'] = status.get('runtime')
    oom = work / 'oom'
    result['oom_killed'] = oom.exists() and oom.read_text().strip() == 'true'
    if result['oom_killed']:
        reasons.append('the container was killed for exceeding its memory limit')
    if not status or status.get('state') != 'available':
        detail = json.dumps({k: (status or {}).get(k) for k in ('state', 'reason', 'error', 'capacity')})
        reasons.append(f'the model was not available: {detail}')
        return result

    start, peak = _json(work / 'rss_start.json'), _json(work / 'rss_peak.json')
    if start:
        result['rss_start_bytes'] = start['rss_bytes']
    if peak:
        result['rss_peak_bytes'] = max(peak['hwm_bytes'], peak['rss_bytes'])
        result['cgroup_peak_bytes'] = peak.get('cgroup_peak_bytes')
    for label, key in (('at start', 'rss_start_bytes'), ('at peak', 'rss_peak_bytes')):
        if result[key] is None:
            reasons.append(f'resident memory {label} was not measured')
        elif result[key] > RSS_CEILING_BYTES:
            reasons.append(f'resident memory {label} is {result[key]} bytes, above {RSS_CEILING_BYTES}')

    run = _json(work / 'run.json')
    if not run:
        reasons.append('the proposal run produced no result: ' + (_tail(work / 'run.err') or 'no output'))
        return result
    result.update(kept=run['kept'], dropped=run['dropped'], raw_output=run['raw_output'],
                  run_seconds=run['run_seconds'],
                  kept_candidates=len(run['kept']), dropped_candidates=len(run['dropped']))
    if run.get('request_error'):
        reasons.append(f'the proposal request failed: {run["request_error"]}')
    elif run.get('parse_error'):
        reasons.append(f'the model\'s output is not the schema\'s JSON: {run["parse_error"]}')
    if result['kept_candidates'] < 1:
        reasons.append('the keep rule kept no candidate over the two fixture documents')
    result['pass'] = not reasons
    return result


def pick(results: list[dict]) -> str | None:
    """The passing candidate with the most kept candidates, then the smaller
    memory requirement (peak resident memory), then the name."""
    passing = [r for r in results if r['pass']]
    if not passing:
        return None
    return min(passing, key=lambda r: (-r['kept_candidates'], r['rss_peak_bytes'], r['name']))['name']


# --- the command line --------------------------------------------------------------------------

def main(argv=None) -> int:
    parser = argparse.ArgumentParser(prog='prove.py')
    sub = parser.add_subparsers(dest='command', required=True)
    wait = sub.add_parser('wait')
    wait.add_argument('--url', default='http://127.0.0.1:9401/status')
    wait.add_argument('--timeout', type=float, default=900)
    sub.add_parser('rss')
    run = sub.add_parser('run')
    run.add_argument('--proof-dir', type=Path, default=Path(__file__).resolve().parent)
    run.add_argument('--runtime-url', default='http://127.0.0.1:9400')
    run.add_argument('--timeout', type=float, default=1800)
    judged = sub.add_parser('judge')
    judged.add_argument('--conf', type=Path, required=True)
    judged.add_argument('--name', required=True)
    judged.add_argument('--work', type=Path, required=True)
    judged.add_argument('--out', type=Path, required=True)
    summary = sub.add_parser('summarize')
    summary.add_argument('--out-dir', type=Path, required=True)
    summary.add_argument('--names', nargs='+', required=True)
    summary.add_argument('--meta', type=Path)
    args = parser.parse_args(argv)

    if args.command == 'wait':
        body = wait_for_status(args.url, args.timeout)
    elif args.command == 'rss':
        body = resident_memory(exclude=os.getpid())
    elif args.command == 'run':
        body = run_fixture(args.proof_dir, args.runtime_url, args.timeout)
    elif args.command == 'judge':
        decoding = json.loads((args.conf.parent / 'decoding.json').read_text())
        body = judge(read_candidates(args.conf)[args.name], args.work, decoding)
        args.out.write_text(json.dumps(body, indent=2, ensure_ascii=False) + '\n')
        return 0
    else:
        results = [json.loads((args.out_dir / f'{name}.json').read_text()) for name in args.names]
        body = {
            'pick': pick(results),
            'rules': {
                'licenses': list(ALLOWED_LICENSES),
                'rss_ceiling_bytes': RSS_CEILING_BYTES,
                'image_added_ceiling_bytes': IMAGE_ADDED_CEILING_BYTES,
                'min_kept_candidates': 1,
                'pick': 'most kept candidates, then the smaller peak resident memory',
            },
            'run': _json(args.meta) if args.meta else None,
            'candidates': results,
        }
        (args.out_dir / 'summary.json').write_text(json.dumps(body, indent=2, ensure_ascii=False) + '\n')
        return 0
    json.dump(body, sys.stdout, ensure_ascii=False)
    sys.stdout.write('\n')
    return 0


if __name__ == '__main__':
    sys.exit(main())
