"""
v8.1 PM Agents REQ-02 (the PM Agents container consumes exactly the PM Agent
streams, one subscriber per project whose `agents` list names a PM Agent,
each with its own home and temporary directory) and REQ-23 (each PM Agent
session can read only its own library credential), as far as they run
without a container.

Each piece is run through the code that runs in production:

- the image's entrypoint (`services/pm-agents/entrypoint`), end to end, with
  a `pm2` and a `sudo` stand-in that record what they are asked to do;
- the credential copy (`copy-credentials`) the root-run install execs, with a
  `chown`/`chgrp` stand-in, since a test is not root;
- the subscriber (`setup/subscriber.js`) consuming a real dispatch from the
  test Redis and starting its session through the real launcher
  (`services/pm-agents/session`), with a `sudo` stand-in that records the
  user it is asked for and runs the rest unchanged, and a stand-in for the
  harness that records what it was started with. The one other substitution
  is the snapshot's source: `/agent-docs` does not exist here, so the
  checkout's `setup/` is passed to the real `createSnapshot` instead.

What needs a real container (a session cannot read the other agent's token,
only the PM Agents container receives the PM Agents' items, two projects'
sessions leave each other's snapshot and skills intact) is the live
campaign's, not this file's.
"""

from __future__ import annotations

import json
import os
import re
import select
import shutil
import stat
import subprocess
import time
import uuid
from pathlib import Path
from urllib.parse import urlparse

import pytest
import redis as redis_lib

SOURCE_ROOT = Path(__file__).resolve().parents[3]
PM_AGENTS = SOURCE_ROOT / 'services' / 'pm-agents'
SETUP = SOURCE_ROOT / 'setup'
CORE_COMPOSE = SOURCE_ROOT / 'services' / 'core' / 'docker-compose.yml'
CORE_MODULE = SOURCE_ROOT / 'setup' / 'modules' / 'core'
MANIFEST = CORE_MODULE / 'package.json'
# A role's instruction file, as the dispatch prompt names it under `/agent-docs`.
BACKEND_INSTRUCTIONS = 'modules/core/instructions/backend-agent.md'

PM_AGENTS_LIST = [('pm-drafting-agent', 'pm-drafting'), ('pm-adjudicating-agent', 'pm-adjudicating')]
SUFFIXES = 'pm-drafting,pm-adjudicating'
# The harness's command, as setup/subscriber.js starts it.
HARNESS = 'claude'


def _executable(path: Path, body: str) -> Path:
    path.write_text(body)
    path.chmod(0o755)
    return path


def _pm_agents_block() -> str:
    text = CORE_COMPOSE.read_text()
    start = text.index('\n  pm-agents:\n')
    # The block runs to the next top-level key; pm-agents is the last service.
    end = re.search(r'\n\S', text[start + 1:])
    return text[start:start + 1 + end.start()] if end else text[start:]


# ------------------------------------------------------------ the agents list

def _manifest_agents() -> dict:
    return json.loads(MANIFEST.read_text())['vertair']['agents']


def test_the_agents_list_is_the_two_pm_agents_with_their_manifest_suffixes():
    lines = [line.split() for line in (PM_AGENTS / 'agents').read_text().splitlines()
             if line.strip() and not line.startswith('#')]
    assert [tuple(line) for line in lines] == PM_AGENTS_LIST
    manifest = _manifest_agents()
    for agent, suffix in PM_AGENTS_LIST:
        assert manifest[agent]['routing']['channelSuffix'] == suffix


def test_no_project_container_lists_a_pm_agent_suffix():
    """REQ-02: project containers never consume a PM Agent stream. Their
    subscriber's default suffixes name neither, and no project template or
    generator sets a suffix list naming one."""
    # A project container with no suffix consumes what the subscriber's own
    # resolution returns for the real modules directory.
    if shutil.which('node') is None:
        pytest.skip('node is not installed on this host')
    resolved = subprocess.run(
        ['node', '-e',
         'const {resolveSuffixes}=require(process.argv[1]);'
         'console.log(JSON.stringify(resolveSuffixes({}, process.argv[2])))',
         str(SETUP / 'channel-suffixes.js'), str(SETUP / 'modules')],
        capture_output=True, text=True, check=True).stdout
    defaults = json.loads(resolved)
    assert defaults and not [s for s in defaults if s.startswith('pm-')]
    offenders = [str(p.relative_to(SOURCE_ROOT))
                 for p in [*(SOURCE_ROOT / 'Docker Templates').iterdir(),
                           SOURCE_ROOT / 'scripts' / 'init-project.sh',
                           *(SOURCE_ROOT / 'scripts' / 'startup').glob('*.sh')]
                 if p.is_file() and re.search(r'pm-drafting|pm-adjudicating', p.read_text())]
    assert offenders == []


# --------------------------------------------------------- the compose block

def test_the_block_adds_only_the_stream_connection_and_no_env_file():
    block = _pm_agents_block()
    assert not re.search(r'^    env_file:', block, re.M)
    env = re.search(r'^    environment:\n((?:      - .*\n)+)', block + '\n', re.M).group(1)
    names = re.findall(r'^      - ([A-Z_]+)=', env, re.M)
    assert names == ['REDIS_HOST', 'REDIS_PORT']
    assert '.env' not in re.sub(r'#.*', '', block)


def test_the_credentials_are_mounted_beneath_the_root_only_directory_and_copied_to_a_tmpfs():
    block = _pm_agents_block()
    assert re.search(r'^      - \.\./pm-agents/credentials:/run/pm-agents-source/library:ro$', block, re.M)
    assert re.search(r'^      - \.\./pm-agents/harness:/run/pm-agents-source/harness:ro$', block, re.M)
    assert re.search(r'^      - \.\./scrummaster/config:/app/config:ro$', block, re.M)
    assert re.search(r'^    tmpfs:\n      - /run/secrets:mode=0755$', block, re.M)
    # Nothing else reaches /run/secrets from the host.
    assert not re.search(r'^      - [^#\n]*:/run/secrets', block, re.M)

    dockerfile = (PM_AGENTS / 'Dockerfile').read_text()
    assert 'mkdir -p /run/pm-agents-source && chmod 0700 /run/pm-agents-source' in dockerfile
    install = (PM_AGENTS / 'install-credentials').read_text()
    assert ('/run/pm-agents-source/library /run/secrets/library \\\n'
            '  /run/pm-agents-source/harness /run/secrets/harness') in install


def test_the_harness_credential_never_enters_the_image_or_the_repository():
    assert 'harness' in (PM_AGENTS / '.dockerignore').read_text().split()
    ignore = (PM_AGENTS / 'harness' / '.gitignore').read_text().splitlines()
    assert '*' in ignore and '!.gitignore' in ignore


# ------------------------------------------------------------ the sudo rules

def _sudoers_rules() -> list[str]:
    """The rules the Dockerfile writes, by running its own loop over the
    agents list (the printf lines are taken from the Dockerfile verbatim)."""
    dockerfile = (PM_AGENTS / 'Dockerfile').read_text()
    (root_rule,) = re.findall(r"printf ('vertair ALL=\(root\)[^']*') ", dockerfile)
    (agent_rule,) = re.findall(r"printf ('Defaults>[^']*') ", dockerfile)
    # v8.2 Shovel Ready Audit Story REQ-05's precondition: each agent's user
    # may run the code mirrors' fetch as root.
    (fetch_rule,) = re.findall(r"printf ('%s ALL=\(root\)[^']*') ", dockerfile)
    script = (f'lib=/usr/local/lib/pm-agents\nprintf {root_rule} "$lib"\n'
              f'while read -r agent suffix; do case "$agent" in \'\' | \'#\'*) continue ;; esac; '
              f'printf {agent_rule} "$agent" "$agent" "$lib"; '
              f'printf {fetch_rule} "$agent" "$lib"; done < "$1"\n')
    out = subprocess.run(['sh', '-c', script, 'sh', str(PM_AGENTS / 'agents')],
                         capture_output=True, text=True, timeout=30, check=True).stdout
    return out.splitlines()


def test_the_agent_user_may_run_only_the_install_as_root_and_only_the_launcher_as_each_agent():
    # Each agent's user may run one command as root, with no argument: the
    # code mirrors' fetch (v8.2 Shovel Ready Audit Story REQ-05's
    # precondition).
    assert _sudoers_rules() == [
        'vertair ALL=(root) NOPASSWD: /usr/local/lib/pm-agents/install-credentials ""',
        'Defaults>pm-drafting-agent !env_reset',
        'vertair ALL=(pm-drafting-agent) NOPASSWD: /usr/local/lib/pm-agents/session',
        'pm-drafting-agent ALL=(root) NOPASSWD: /usr/local/lib/pm-agents/fetch-code ""',
        'Defaults>pm-adjudicating-agent !env_reset',
        'vertair ALL=(pm-adjudicating-agent) NOPASSWD: /usr/local/lib/pm-agents/session',
        'pm-adjudicating-agent ALL=(root) NOPASSWD: /usr/local/lib/pm-agents/fetch-code ""',
    ]


@pytest.mark.skipif(shutil.which('visudo') is None, reason='visudo is not installed on this host')
def test_the_sudo_rules_parse(tmp_path):
    rules = tmp_path / 'pm-agents'
    rules.write_text('\n'.join(_sudoers_rules()) + '\n')
    result = subprocess.run(['visudo', '-c', '-f', str(rules)], capture_output=True, text=True, timeout=30)
    assert result.returncode == 0, result.stdout + result.stderr


def test_each_agent_has_a_user_and_a_directory_only_it_can_enter():
    dockerfile = (PM_AGENTS / 'Dockerfile').read_text()
    assert 'adduser -S -D -H -G "$group" -s /sbin/nologin "$agent"' in dockerfile
    assert ('mkdir "$state/sessions/$agent" && chown "$agent" "$state/sessions/$agent" '
            '&& chmod 0700 "$state/sessions/$agent"') in dockerfile
    assert re.search(r'^ENTRYPOINT \["/usr/local/lib/pm-agents/entrypoint"\]$', dockerfile, re.M)
    assert re.search(r'^USER vertair$', dockerfile, re.M)


# ------------------------------------------------------------ the entrypoint

def _run_entrypoint(tmp_path, projects):
    bin_dir = tmp_path / 'bin'
    bin_dir.mkdir()
    log = tmp_path / 'calls.log'
    # Each stand-in appends one JSON line: its name, argv and the environment
    # the entrypoint gave it.
    record = ('#!/usr/bin/env bash\n'
              'node -e \'const fs=require("fs");fs.appendFileSync(process.argv[1], JSON.stringify('
              '{cmd: process.argv[2], argv: process.argv.slice(3), env: process.env, '
              'umask: process.umask().toString(8)})+"\\n")\' '
              f'"{log}" "$(basename "$0")" "$@"\n')
    _executable(bin_dir / 'sudo', record)
    _executable(bin_dir / 'pm2', record)
    config = tmp_path / 'projects.json'
    config.write_text(json.dumps({'projects': projects}))
    state = tmp_path / 'state'
    env = {**os.environ, 'PATH': f'{bin_dir}:{os.environ["PATH"]}', 'PM_AGENTS_LIB': str(PM_AGENTS),
           'PM_AGENTS_STATE': str(state), 'PM_AGENTS_AGENT_DOCS': '/agent-docs',
           'PROJECTS_CONFIG_PATH': str(config)}
    result = subprocess.run([str(PM_AGENTS / 'entrypoint'), 'echo', 'the container command ran'],
                            env=env, capture_output=True, text=True, timeout=60)
    calls = [json.loads(line) for line in log.read_text().splitlines()] if log.exists() else []
    return result, calls, state


def test_the_entrypoint_starts_one_subscriber_per_project_enabling_a_pm_agent(tmp_path):
    result, calls, state = _run_entrypoint(tmp_path, [
        {'name': 'alpha', 'agents': ['refinement-agent', 'pm-drafting-agent', 'pm-adjudicating-agent']},
        {'name': 'beta', 'agents': ['backend-agent']},
        {'name': 'gamma', 'agents': ['pm-adjudicating-agent']},
        {'name': 'delta'},
    ])
    assert result.returncode == 0, result.stderr
    assert result.stdout.rstrip().endswith('the container command ran')

    # The credentials are installed, as root through sudo, before any
    # subscriber starts.
    assert calls[0]['cmd'] == 'sudo'
    assert calls[0]['argv'] == ['-n', '/usr/local/lib/pm-agents/install-credentials']

    starts = [call for call in calls if call['cmd'] == 'pm2' and call['argv'][:1] == ['start']]
    assert [call['argv'] for call in starts] == [
        ['start', '/agent-docs/subscriber.js', '--name', 'subscriber-alpha'],
        ['start', '/agent-docs/subscriber.js', '--name', 'subscriber-gamma'],
    ]
    homes, tmps = set(), set()
    for call, project in zip(starts, ['alpha', 'gamma']):
        env = call['env']
        assert env['PROJECT_NAME'] == project
        assert env['AGENT_CHANNEL_SUFFIXES'] == SUFFIXES
        assert env['VERTAIR_SESSION_LAUNCHER'] == str(PM_AGENTS / 'session')
        assert env['PM2_HOME'] == str(state / 'pm2')
        assert env['HOME'] == str(state / 'subscribers' / project / 'home')
        assert env['TMPDIR'] == str(state / 'subscribers' / project / 'tmp')
        assert stat.S_IMODE(os.stat(env['HOME']).st_mode) == 0o700
        assert stat.S_IMODE(os.stat(env['TMPDIR']).st_mode) == 0o750
        assert call['umask'] == '27'
        homes.add(env['HOME'])
        tmps.add(env['TMPDIR'])
    assert len(homes) == 2 and len(tmps) == 2


def test_the_entrypoint_starts_none_when_no_project_enables_a_pm_agent(tmp_path):
    result, calls, _ = _run_entrypoint(tmp_path, [{'name': 'beta', 'agents': ['backend-agent']}])
    assert result.returncode == 0, result.stderr
    assert not [call for call in calls if call['cmd'] == 'pm2' and call['argv'][:1] == ['start']]
    assert 'no subscriber started' in result.stderr
    assert result.stdout.rstrip().endswith('the container command ran')


def test_the_entrypoint_refuses_a_project_name_that_is_not_a_plain_name(tmp_path):
    result, calls, _ = _run_entrypoint(tmp_path, [{'name': '../escape', 'agents': ['pm-drafting-agent']}])
    assert result.returncode != 0
    assert 'is not a plain name' in result.stderr
    assert not [call for call in calls if call['cmd'] == 'pm2' and call['argv'][:1] == ['start']]
    assert 'the container command ran' not in result.stdout


# ------------------------------------------------------ the credential copy

def _run_copy(tmp_path, library_files, harness_files):
    bin_dir = tmp_path / 'bin'
    bin_dir.mkdir()
    owners = tmp_path / 'owners.log'
    stand_in = f'#!/usr/bin/env bash\nprintf "%s %s\\n" "$(basename "$0") $1" "$2" >> "{owners}"\n'
    _executable(bin_dir / 'chown', stand_in)
    _executable(bin_dir / 'chgrp', stand_in)
    library_src, harness_src = tmp_path / 'library-src', tmp_path / 'harness-src'
    library_src.mkdir()
    harness_src.mkdir()
    for name, value in library_files.items():
        if isinstance(value, Path):
            (library_src / name).symlink_to(value)
        else:
            (library_src / name).write_text(value)
    for name, value in harness_files.items():
        (harness_src / name).write_text(value)
    library_dst, harness_dst = tmp_path / 'secrets' / 'library', tmp_path / 'secrets' / 'harness'
    result = subprocess.run(
        [str(PM_AGENTS / 'copy-credentials'), str(PM_AGENTS / 'agents'), str(library_src), str(library_dst),
         str(harness_src), str(harness_dst), 'agents-group'],
        env={**os.environ, 'PATH': f'{bin_dir}:{os.environ["PATH"]}'},
        capture_output=True, text=True, timeout=60)
    calls = owners.read_text().splitlines() if owners.exists() else []
    return result, calls, library_dst, harness_dst


def test_each_library_credential_is_copied_for_its_agents_user_alone(tmp_path):
    result, calls, library_dst, harness_dst = _run_copy(
        tmp_path,
        {'pm-drafting-agent': 'drafting-token\n', 'pm-adjudicating-agent': 'adjudicating-token\n',
         'refinement-agent': 'not a pm agent\n'},
        {'HARNESS_CREDENTIAL': 'harness-value\n', 'not-a-name': 'skipped\n'})
    assert result.returncode == 0, result.stderr
    assert sorted(p.name for p in library_dst.iterdir()) == ['pm-adjudicating-agent', 'pm-drafting-agent']
    for agent in ('pm-drafting-agent', 'pm-adjudicating-agent'):
        path = library_dst / agent
        assert stat.S_IMODE(path.stat().st_mode) == 0o400
        assert f'chown {agent} {library_dst}/{agent}.new' in calls
    assert (library_dst / 'pm-drafting-agent').read_text() == 'drafting-token\n'
    assert stat.S_IMODE(library_dst.stat().st_mode) == 0o755

    assert [p.name for p in harness_dst.iterdir()] == ['HARNESS_CREDENTIAL']
    assert stat.S_IMODE((harness_dst / 'HARNESS_CREDENTIAL').stat().st_mode) == 0o440
    assert stat.S_IMODE(harness_dst.stat().st_mode) == 0o750
    assert f'chgrp agents-group {harness_dst}' in calls
    assert f'chgrp agents-group {harness_dst}/HARNESS_CREDENTIAL.new' in calls


def test_a_missing_or_linked_credential_is_reported_and_skipped(tmp_path):
    target = tmp_path / 'elsewhere'
    target.write_text('a file the link points at\n')
    result, _, library_dst, _ = _run_copy(tmp_path, {'pm-drafting-agent': target}, {})
    assert result.returncode == 0, result.stderr
    assert list(library_dst.iterdir()) == []
    assert 'no library credential for pm-drafting-agent' in result.stderr
    assert 'no library credential for pm-adjudicating-agent' in result.stderr
    assert 'no harness credential' in result.stderr


# ---------------------------------- the subscriber, through a real dispatch

# Loaded before subscriber.js: the real createSnapshot, given the checkout's
# setup/ as its source because /agent-docs does not exist on this host.
PRELOAD = """
const snapshot = require(process.env.TEST_SNAPSHOT_MODULE);
const createSnapshot = snapshot.createSnapshot;
snapshot.createSnapshot = (options = {}) => createSnapshot({ source: process.env.TEST_AGENT_DOCS, ...options });
"""

HARNESS_STAND_IN = """#!/usr/bin/env bash
# Records what the session was started with, as one JSON line.
prompt="$(cat)"
dispatch_dir="$(dirname "$VERTAIR_COMMONS_DIR")"
node -e '
  const fs = require("fs");
  const [record, prompt, dispatchDir] = process.argv.slice(1);
  const mode = p => (fs.statSync(p).mode & 0o7777).toString(8);
  fs.appendFileSync(record, JSON.stringify({
    argv: process.argv.slice(4), prompt, env: process.env, umask: process.umask().toString(8),
    dispatchDirMode: mode(dispatchDir), stateMode: mode(dispatchDir + "/state"),
    definitionMode: mode(dispatchDir + "/modules/core/instructions/backend-agent.md"),
  }) + "\\n");
' "$TEST_RECORD" "$prompt" "$dispatch_dir" "$@"
"""

SUDO_STAND_IN = """#!/usr/bin/env bash
# Records the user it is asked for, then runs the command as this user.
printf '%s\\n' "$*" >> "$TEST_SUDO_LOG"
[ "$1" = -n ] && [ "$2" = -u ] && [ "$4" = -- ] || { echo "unexpected sudo arguments: $*" >&2; exit 1; }
export TEST_SESSION_USER="$3"
shift 4
exec "$@"
"""

# `id -un` in the launcher names the agent's user; here it names the user
# the stand-in sudo was asked for.
ID_STAND_IN = """#!/usr/bin/env bash
if [ "$1" = -un ] && [ -n "${TEST_SESSION_USER:-}" ]; then echo "$TEST_SESSION_USER"; exit 0; fi
exec /usr/bin/id "$@"
"""


class Subscriber:
    def __init__(self, tmp_path: Path, *, launcher: bool):
        self.project = f't4pm-{uuid.uuid4().hex[:10]}'
        url = urlparse(os.environ['REDIS_TEST_URL'])
        self.redis = redis_lib.Redis(host=url.hostname or 'localhost', port=url.port or 6379, decode_responses=True)
        self.bin = tmp_path / 'bin'
        self.bin.mkdir()
        _executable(self.bin / HARNESS, HARNESS_STAND_IN)
        _executable(self.bin / 'sudo', SUDO_STAND_IN)
        _executable(self.bin / 'id', ID_STAND_IN)
        preload = tmp_path / 'preload.js'
        preload.write_text(PRELOAD)
        self.record = tmp_path / 'harness.log'
        self.sudo_log = tmp_path / 'sudo.log'
        self.sessions = tmp_path / 'sessions'
        self.sessions.mkdir()
        harness_dir = tmp_path / 'harness'
        harness_dir.mkdir()
        (harness_dir / 'HARNESS_CREDENTIAL').write_text('harness-value\n')
        home, tmp = tmp_path / 'subscriber-home', tmp_path / 'subscriber-tmp'
        home.mkdir()
        tmp.mkdir()
        self.home, self.tmp = home, tmp
        env = {
            'PATH': f'{self.bin}:{os.environ["PATH"]}',
            'NODE_PATH': subprocess.run(['npm', 'root', '-g'], capture_output=True, text=True,
                                        timeout=60, check=True).stdout.strip(),
            'PROJECT_NAME': self.project,
            'REDIS_HOST': url.hostname or 'localhost',
            'REDIS_PORT': str(url.port or 6379),
            'AGENT_CHANNEL_SUFFIXES': SUFFIXES,
            'AGENT_MAX_ATTEMPTS': '1',
            'HOME': str(home),
            'TMPDIR': str(tmp),
            'TEST_SNAPSHOT_MODULE': str(SETUP / 'dispatch-snapshot.js'),
            'TEST_AGENT_DOCS': str(SETUP),
            'TEST_RECORD': str(self.record),
            'TEST_SUDO_LOG': str(self.sudo_log),
            'PM_AGENTS_SESSION_ROOT': str(self.sessions),
            'PM_AGENTS_HARNESS_DIR': str(harness_dir),
            'PM_AGENTS_AGENT_DOCS': str(SETUP),
        }
        if launcher:
            env['VERTAIR_SESSION_LAUNCHER'] = str(PM_AGENTS / 'session')
        # The umask the entrypoint gives every subscriber.
        self.proc = subprocess.Popen(['node', '-r', str(preload), str(SETUP / 'subscriber.js')], env=env,
                                     stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True,
                                     preexec_fn=lambda: os.umask(0o027))
        self.output: list[str] = []
        self._wait_for(lambda: sum('Consuming' in line for line in self.output) == 2, 60)

    def _read(self, timeout: float) -> None:
        ready, _, _ = select.select([self.proc.stdout], [], [], timeout)
        if ready:
            line = self.proc.stdout.readline()
            if line:
                self.output.append(line)

    def _wait_for(self, condition, timeout: float) -> None:
        deadline = time.monotonic() + timeout
        while not condition():
            if time.monotonic() > deadline or self.proc.poll() is not None:
                raise AssertionError('subscriber output:\n' + ''.join(self.output))
            self._read(0.2)

    def dispatch(self, suffix: str, prompt: str) -> str:
        task_id = str(uuid.uuid4())
        envelope = {
            'schemaVersion': '1', 'messageId': str(uuid.uuid4()), 'kind': 'task', 'project': self.project,
            'taskId': task_id, 'contextId': str(uuid.uuid4()), 'correlationId': None,
            'createdAt': '2026-12-21T00:00:00.000Z',
            'payload': {'kind': 'message', 'messageId': str(uuid.uuid4()), 'taskId': task_id, 'role': 'user',
                        'parts': [{'kind': 'text', 'text': prompt}]},
        }
        self.redis.xadd(f'vertair:agent:{self.project}:{suffix}', {'data': json.dumps(envelope)})
        return task_id

    def status(self, task_id: str, timeout: float = 60) -> dict:
        found: list[dict] = []

        def seen():
            for _, fields in self.redis.xrange(f'vertair:gateway:{self.project}'):
                envelope = json.loads(fields['data'])
                if envelope['taskId'] == task_id and envelope['kind'] == 'task_status':
                    found.append(envelope['payload'])
                    return True
            return False

        self._wait_for(seen, timeout)
        return found[0]

    def harness_calls(self) -> list[dict]:
        return [json.loads(line) for line in self.record.read_text().splitlines()] if self.record.exists() else []

    def sudo_calls(self) -> list[str]:
        return self.sudo_log.read_text().splitlines() if self.sudo_log.exists() else []

    def stop(self) -> None:
        self.proc.terminate()
        try:
            self.proc.wait(timeout=15)
        except subprocess.TimeoutExpired:
            self.proc.kill()
        keys = [f'vertair:gateway:{self.project}'] + [
            key for suffix in SUFFIXES.split(',')
            for key in (f'vertair:agent:{self.project}:{suffix}', f'vertair:agent:{self.project}:{suffix}:dead')]
        self.redis.delete(*keys)


@pytest.fixture
def pm_subscriber(tmp_path):
    subscriber = Subscriber(tmp_path, launcher=True)
    yield subscriber
    subscriber.stop()


@pytest.fixture
def project_subscriber(tmp_path):
    subscriber = Subscriber(tmp_path, launcher=False)
    yield subscriber
    subscriber.stop()


# The binding's tables (Agent Definitions REQ-09): the only place a harness
# tool or model is named, read here so this file names neither.
BINDING_TABLES = SETUP / 'binding' / 'tables.json'


def _tables() -> dict:
    return json.loads(BINDING_TABLES.read_text())


def _block(agent: str, model: str, tools: list[str], skills: list[str]) -> str:
    # One `Name: value` line per field, lists comma-separated; the subscriber
    # refuses a block that lacks any of the four required fields.
    return (f'## DISPATCH\nAgent id: {agent}\nModel: {model}\n'
            f'Tools: {",".join(tools)}\nSkills: {",".join(skills)}\n\n')


def _dispatch_prompt(agent: str) -> str:
    """The block ScrumMaster writes for a PM Agent: the manifest entry's
    requested tools and skills (Agent Definitions REQ-12; Agent Migration
    REQ-04), and its model reference resolved through the model table."""
    entry = _manifest_agents()[agent]
    return (_block(agent, _tables()['models'][entry['model']], entry['tools'], entry['skills'])
            + f'Read /agent-docs/{BACKEND_INSTRUCTIONS} and do the task.')


# Agent Migration REQ-04: a PM Agent session's skills directory holds exactly these.
PM_AGENT_SKILLS = ['a2a-submit', 'comment-threads', 'requirements-first']


def test_each_pm_agent_session_runs_as_its_own_user_with_its_own_home(pm_subscriber):
    """REQ-23 through the subscriber's real dispatch path: each session is
    started through sudo as the user named for its agent, by the launcher,
    with a home and temporary directory under that agent's own directory,
    the snapshot's skills installed there, and the harness's credential."""
    drafting = pm_subscriber.dispatch('pm-drafting', _dispatch_prompt('pm-drafting-agent'))
    assert pm_subscriber.status(drafting)['status'] == 'completed'
    adjudicating = pm_subscriber.dispatch('pm-adjudicating', _dispatch_prompt('pm-adjudicating-agent'))
    assert pm_subscriber.status(adjudicating)['status'] == 'completed'

    launcher = str(PM_AGENTS / 'session')
    # The binding's launch arguments (Agent Definitions REQ-09): the model on
    # every launch; the PM Agents are granted every tool the tool table maps,
    # so no harness tool is removed and no --disallowedTools is passed.
    model = _tables()['models']['standard']
    base_args = f'--print --dangerously-skip-permissions --model {model} -'
    assert pm_subscriber.sudo_calls() == [
        f'-n -u pm-drafting-agent -- {launcher} {HARNESS} {base_args}',
        f'-n -u pm-adjudicating-agent -- {launcher} {HARNESS} {base_args}',
    ]

    calls = pm_subscriber.harness_calls()
    assert [call['env']['VERTAIR_AGENT_ID'] for call in calls] == ['pm-drafting-agent', 'pm-adjudicating-agent']
    homes = set()
    for call, agent in zip(calls, ['pm-drafting-agent', 'pm-adjudicating-agent']):
        env = call['env']
        own = pm_subscriber.sessions / agent / pm_subscriber.project
        assert env['HOME'] == str(own / 'home')
        assert env['TMPDIR'] == str(own / 'tmp')
        assert env['HOME'] != str(pm_subscriber.home)
        homes.add(env['HOME'])
        # The dispatch's effective skills, kept in its snapshot and installed
        # in the session's own home by the launcher: exactly the three Agent
        # Migration REQ-04 names, one of them (requirements-first) from the
        # core module's skills/ rather than the commons'.
        skills = Path(env['HOME']) / '.claude' / 'skills'
        assert sorted(p.name for p in skills.iterdir()) == PM_AGENT_SKILLS
        assert (skills / 'requirements-first' / 'SKILL.md').is_file()
        assert env['PATH'].split(':')[0] == env['VERTAIR_COMMONS_DIR'] + '/tools'
        assert env['HARNESS_CREDENTIAL'] == 'harness-value'
        assert call['umask'] == '2'
        # The block is removed and the definition's path is the snapshot's.
        assert '## DISPATCH' not in call['prompt']
        assert '/agent-docs/' not in call['prompt']
        # The snapshot is readable by the session's group, and only its
        # state directory writable.
        assert int(call['dispatchDirMode'], 8) & 0o070 == 0o050
        assert int(call['stateMode'], 8) & 0o070 == 0o070
        assert int(call['definitionMode'], 8) & 0o070 == 0o040
    assert len(homes) == 2


def test_a_dispatch_naming_no_agent_starts_no_session_in_the_pm_agents_container(pm_subscriber):
    """REQ-23: the subscriber's own user may run the launcher as either
    agent, so no session runs as it."""
    no_block = pm_subscriber.dispatch('pm-drafting', 'A prompt with no dispatch block.')
    status = pm_subscriber.status(no_block)
    assert status['status'] == 'failed'
    assert status['reason'] == 'invalid_message'
    assert 'does not open with a ## DISPATCH block' in status['diagnostic']
    # A block without its Agent id line is refused the same way.
    no_agent = pm_subscriber.dispatch(
        'pm-drafting', '## DISPATCH\nModel: m\nTools: \nSkills: \n\nDo the task.')
    status = pm_subscriber.status(no_agent)
    assert status['status'] == 'failed'
    assert status['reason'] == 'invalid_message'
    assert 'has no "Agent id" line' in status['diagnostic']
    assert pm_subscriber.sudo_calls() == []
    assert pm_subscriber.harness_calls() == []


def test_a_project_container_starts_the_harness_directly_as_before(project_subscriber):
    """Without VERTAIR_SESSION_LAUNCHER (every project container), nothing
    changes: the harness starts directly, as the subscriber's own user, with
    the subscriber's home."""
    # Every dispatch carries the block (Agent Definitions REQ-09); this one
    # grants no tool, so the binding removes every harness tool the tool
    # table maps (REQ-08), in the table's order.
    tables = _tables()
    model = tables['models']['standard']
    task = project_subscriber.dispatch(
        'pm-drafting', _block('pm-drafting-agent', model, [], []) + 'Do the task.')
    assert project_subscriber.status(task)['status'] == 'completed'
    assert project_subscriber.sudo_calls() == []
    (call,) = project_subscriber.harness_calls()
    removed = list(dict.fromkeys(tool for tools in tables['tools'].values() for tool in tools))
    assert removed
    assert call['argv'] == ['--print', '--dangerously-skip-permissions', '--model', model,
                            f'--disallowedTools={",".join(removed)}', '-']
    assert call['env']['HOME'] == str(project_subscriber.home)
    # The session's agent id is the block's.
    assert call['env']['VERTAIR_AGENT_ID'] == 'pm-drafting-agent'
