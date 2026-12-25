"""
v8.1 PM Agents REQ-02 (the PM Agents container consumes exactly the PM Agent
streams, one runtime per project whose `agents` list names a PM Agent,
each with its own home and temporary directory) and REQ-23 (each PM Agent
session can read only its own library credential), as far as they run
without a container.

Each piece is run through the code that runs in production:

- the image's entrypoint (`services/pm-agents/entrypoint`), end to end, with
  a `pm2` and a `sudo` stand-in that record what they are asked to do;
- the credential copy (`copy-credentials`) the root-run install execs, with a
  `chown`/`chgrp` stand-in, since a test is not root;
- the agent runtime (`setup/runtime/main.ts`) consuming a real dispatch from
  the test Redis, against an in-process fake of Core's thread routes (the
  runtime's own test support), and starting its session through the real
  launcher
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
# The harness's command, as the runtime's launch starts it.
HARNESS = 'claude'
# The entrypoint starts each runtime under tini's subreaper mode (Agent
# Runtime REQ-13), named as a project container's pm2 process is named.
RUNTIME_START = ['start', 'tini']
RUNTIME_COMMAND = ['--interpreter', 'none', '--', '-s', '--', 'node', '/agent-docs/runtime/main.ts']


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
    runtime's default suffixes name neither, and no project template or
    generator sets a suffix list naming one."""
    # A project container with no suffix consumes what the runtime's own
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
    # C12: the Quality Engineer's and the Archivist's streams, whose agents are
    # kept out of the Refinement offer, are consumed by a default container.
    assert {'quality', 'archivist'} <= set(defaults)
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
    assert re.search(r'^      - \.\./pm-agents/memory-credentials:/run/pm-agents-source/memory:ro$', block, re.M)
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


def test_the_image_installs_python3_for_the_audits_mechanical_checks():
    # Shovel Ready Audit Story REQ-04: the check tools are Python 3 scripts.
    dockerfile = (PM_AGENTS / 'Dockerfile').read_text()
    install = re.search(r'apk add --no-cache((?: \\\n    \S+)+)', dockerfile)
    assert install and 'python3' in install.group(1).split()


# ------------------------------------------------------------ the sudo rules

def _sudoers_rules() -> list[str]:
    """The rules the Dockerfile writes, by running its own loop over the
    agents list (the printf lines are taken from the Dockerfile verbatim)."""
    dockerfile = (PM_AGENTS / 'Dockerfile').read_text()
    (root_rule,) = re.findall(r"printf ('vertair ALL=\(root\)[^']*') ", dockerfile)
    (agent_rule,) = re.findall(r"printf ('Defaults>%s[^']*') ", dockerfile)
    # v8.2 Shovel Ready Audit Story REQ-05's precondition: each agent's user
    # may run the code mirrors' fetch as root.
    (fetch_rule,) = re.findall(r"printf ('%s ALL=\(root\)[^']*') ", dockerfile)
    (kill_rule,) = re.findall(r"printf ('vertair ALL=\(%s\) NOPASSWD: /bin/kill[^']*') ", dockerfile)
    # v9.2 Chat Panel REQ-03: the container's user may run the chat launcher
    # as library-chat, written after the agents' loop.
    (chat_rule,) = re.findall(r"printf ('Defaults>library-chat[^']*') ", dockerfile)
    script = (f'lib=/usr/local/lib/pm-agents\nprintf {root_rule} "$lib"\n'
              f'while read -r agent suffix; do case "$agent" in \'\' | \'#\'*) continue ;; esac; '
              f'printf {agent_rule} "$agent" "$agent" "$lib"; '
              f'printf {fetch_rule} "$agent" "$lib"; printf {kill_rule} "$agent"; done < "$1"\n'
              f'printf {chat_rule} "$lib"\n')
    out = subprocess.run(['sh', '-c', script, 'sh', str(PM_AGENTS / 'agents')],
                         capture_output=True, text=True, timeout=30, check=True).stdout
    return out.splitlines()


def test_the_agent_user_may_run_only_the_install_as_root_and_only_the_launchers_as_each_agent_and_the_chat_user():
    # Each agent's user may run one command as root, with no argument: the
    # code mirrors' fetch (v8.2 Shovel Ready Audit Story REQ-05's
    # precondition).
    assert _sudoers_rules() == [
        'vertair ALL=(root) NOPASSWD: /usr/local/lib/pm-agents/install-credentials ""',
        'Defaults>pm-drafting-agent !env_reset',
        'vertair ALL=(pm-drafting-agent) NOPASSWD: /usr/local/lib/pm-agents/session',
        'pm-drafting-agent ALL=(root) NOPASSWD: /usr/local/lib/pm-agents/fetch-code ""',
        'vertair ALL=(pm-drafting-agent) NOPASSWD: /bin/kill',
        'Defaults>pm-adjudicating-agent !env_reset',
        'vertair ALL=(pm-adjudicating-agent) NOPASSWD: /usr/local/lib/pm-agents/session',
        'pm-adjudicating-agent ALL=(root) NOPASSWD: /usr/local/lib/pm-agents/fetch-code ""',
        'vertair ALL=(pm-adjudicating-agent) NOPASSWD: /bin/kill',
        # v9.2 Chat Panel REQ-03: the chat launcher, as library-chat, keeping
        # the environment the chat process gives it. library-chat itself may
        # run nothing, so it has no fetch-code rule (REQ-08).
        'Defaults>library-chat !env_reset',
        'vertair ALL=(library-chat) NOPASSWD: /usr/local/lib/pm-agents/chat/launch',
    ]


@pytest.mark.skipif(shutil.which('visudo') is None, reason='visudo is not installed on this host')
def test_the_sudo_rules_parse(tmp_path):
    rules = tmp_path / 'pm-agents'
    rules.write_text('\n'.join(_sudoers_rules()) + '\n')
    result = subprocess.run(['visudo', '-c', '-f', str(rules)], capture_output=True, text=True, timeout=30)
    assert result.returncode == 0, result.stdout + result.stderr


# ---------------------------------------- the chat user (v9.2 Chat Panel)

CHAT_USER = 'library-chat'


def _agents_loop(dockerfile: str) -> str:
    start = dockerfile.index('while read -r agent suffix; do')
    return dockerfile[start:dockerfile.index('done < "$lib/agents"', start)]


def test_the_chat_user_is_created_apart_from_the_agents_list_in_the_agents_group():
    """Chat Panel REQ-03, REQ-08: library-chat is created after the agents'
    loop, so it is no PM Agent and gets neither a fetch-code rule nor a
    library credential; it is in the agent user's group, which writes the
    library and reads /run/secrets/harness; and it has a directory only it
    can enter, for its sessions' homes."""
    dockerfile = (PM_AGENTS / 'Dockerfile').read_text()
    create = 'adduser -S -D -H -G "$group" -s /sbin/nologin library-chat'
    assert dockerfile.count(create) == 1
    loop = _agents_loop(dockerfile)
    assert CHAT_USER not in loop
    assert dockerfile.index(create) > dockerfile.index('done < "$lib/agents"')
    assert ('mkdir "$state/chat-sessions" && chown library-chat "$state/chat-sessions" '
            '&& chmod 0700 "$state/chat-sessions"') in dockerfile
    # The launcher's default is that directory, and the harness's credential
    # directory the one install-credentials fills for the agents' group.
    launch = (PM_AGENTS / 'chat' / 'launch').read_text()
    assert 'chat_root="${PM_AGENTS_CHAT_ROOT:-/var/lib/pm-agents/chat-sessions}"' in launch
    assert 'harness_dir="${PM_AGENTS_HARNESS_DIR:-/run/secrets/harness}"' in launch
    # The chat process and its launcher are in the image, the launcher
    # executable.
    assert re.search(r'^COPY chat /usr/local/lib/pm-agents/chat/$', dockerfile, re.M)
    assert 'chmod 0755 "$lib/chat/launch"' in dockerfile
    # The rule the chat user gets is only the one the container's user holds
    # for it (the full rule list is asserted above); library-chat itself runs
    # nothing through sudo.
    assert not [rule for rule in _sudoers_rules() if rule.startswith(f'{CHAT_USER} ')]


def test_the_chat_user_is_in_no_agents_list_module_or_project():
    """Chat Panel REQ-08: library-chat is never a dispatch target."""
    listed = [line.split()[0] for line in (PM_AGENTS / 'agents').read_text().splitlines()
              if line.strip() and not line.startswith('#')]
    assert CHAT_USER not in listed
    # The agents a dispatch can target are the ones the installed modules'
    # manifests offer; the chat user is in none of them.
    manifests = sorted((SOURCE_ROOT / 'setup' / 'modules').glob('*/package.json'))
    assert manifests
    for manifest in manifests:
        agents = json.loads(manifest.read_text()).get('vertair', {}).get('agents', {})
        assert CHAT_USER not in agents
    configs = [SOURCE_ROOT / 'services' / 'scrummaster' / 'config',
               SOURCE_ROOT / 'services' / 'scrummaster' / 'test' / 'fixtures']
    for config in configs:
        projects = json.loads((config / 'projects.json').read_text())['projects']
        assert not [project['name'] for project in projects if CHAT_USER in project.get('agents', [])]


def test_the_chat_launcher_gives_each_session_its_own_home_umask_and_the_harness_credential(tmp_path):
    """Chat Panel REQ-03, run directly (the chat process's own tests run it
    through the runner and sudo): umask 002, a home and temporary directory
    named for the session under the chat user's directory, the harness's
    credential exported, the working tree as the working directory, and a
    session id that is not one refused."""
    chat_root, harness, worktree = tmp_path / 'chat-sessions', tmp_path / 'harness', tmp_path / 'library'
    for directory in (chat_root, harness, worktree):
        directory.mkdir()
    (harness / 'HARNESS_CREDENTIAL').write_text('harness-value\n')
    (harness / 'not-a-name').write_text('skipped\n')
    record = tmp_path / 'record.json'
    tool = _executable(tmp_path / 'tool', '#!/usr/bin/env bash\nprompt="$(cat)"\n'
                       'node -e \'require("fs").writeFileSync(process.argv[1], JSON.stringify({argv: '
                       'process.argv.slice(2), env: process.env, cwd: process.cwd(), '
                       'umask: process.umask().toString(8)}))\' "$TEST_RECORD" "$prompt" "$@"\n')
    session_id = str(uuid.uuid4())
    env = {'PATH': os.environ['PATH'], 'PM_AGENTS_CHAT_ROOT': str(chat_root), 'PM_AGENTS_HARNESS_DIR': str(harness),
           'VERTAIR_CHAT_SESSION_ID': session_id, 'VERTAIR_CHAT_WORKDIR': str(worktree),
           'TEST_RECORD': str(record)}
    result = subprocess.run([str(PM_AGENTS / 'chat' / 'launch'), str(tool), 'an argument'], input='the prompt',
                            env=env, capture_output=True, text=True, timeout=60)
    assert result.returncode == 0, result.stderr
    ran = json.loads(record.read_text())
    assert ran['argv'] == ['the prompt', 'an argument']
    assert ran['cwd'] == str(worktree)
    assert ran['umask'] == '2'
    assert ran['env']['HOME'] == str(chat_root / session_id / 'home')
    assert ran['env']['TMPDIR'] == str(chat_root / session_id / 'tmp')
    assert stat.S_IMODE(os.stat(chat_root / session_id).st_mode) == 0o700
    assert ran['env']['HARNESS_CREDENTIAL'] == 'harness-value'
    assert 'not-a-name' not in ran['env']

    refused = subprocess.run([str(PM_AGENTS / 'chat' / 'launch'), str(tool)],
                             env={**env, 'VERTAIR_CHAT_SESSION_ID': '../escape'},
                             capture_output=True, text=True, timeout=60)
    assert refused.returncode == 64
    assert 'is not a session id' in refused.stderr


def test_an_assignment_to_the_chat_user_is_refused_on_the_internal_port(clean_db):
    """Chat Panel REQ-08: POST /admin/work-items assigning a configured
    project's item to library-chat answers 400 ASSIGNMENT_REJECTED naming
    UNKNOWN_AGENT, as any agent id outside the catalog is."""
    from django.test import Client

    from workitems.models import WorkItem

    item_id = uuid.uuid4()
    response = Client().post('/admin/work-items', data=json.dumps({
        'id': str(item_id), 'project': 'test-project', 'type': 'task', 'displayName': 'For the chat user',
        'assigneeAgentId': CHAT_USER,
    }), content_type='application/json')
    assert response.status_code == 400
    body = response.json()
    assert body['error'] == 'ASSIGNMENT_REJECTED'
    assert 'UNKNOWN_AGENT' in body['message'] and f'"{CHAT_USER}"' in body['message']
    assert not WorkItem.objects.filter(id=item_id).exists()


def test_the_admin_work_item_form_refuses_an_assignment_to_the_chat_user(clean_db):
    """Chat Panel REQ-08: the admin's work-item form refuses the same
    assignment, and the item keeps no assignee."""
    from tests.test_admin import _admin_client, _work_item_form
    from workitems import store
    from workitems.models import WorkItem

    client = _admin_client(clean_db)
    item_id = uuid.uuid4()
    store.create_work_item({'id': item_id, 'project': 'test-project', 'type': 'task', 'displayName': 'X'})
    response = client.post(f'/django-admin/workitems/workitem/{item_id}/change/',
                           data=_work_item_form(item_id, {'assignee_agent_id': CHAT_USER}))
    assert response.status_code in (200, 302)
    page = client.get(response.headers['Location']).content.decode() if response.status_code == 302 \
        else response.content.decode()
    assert 'UNKNOWN_AGENT' in page
    assert WorkItem.objects.get(id=item_id).assignee_agent_id in (None, '')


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


def test_the_entrypoint_starts_one_runtime_per_project_enabling_a_pm_agent(tmp_path):
    result, calls, state = _run_entrypoint(tmp_path, [
        {'name': 'alpha', 'agents': ['refinement-agent', 'pm-drafting-agent', 'pm-adjudicating-agent']},
        {'name': 'beta', 'agents': ['backend-agent']},
        {'name': 'gamma', 'agents': ['pm-adjudicating-agent']},
        {'name': 'delta'},
    ])
    assert result.returncode == 0, result.stderr
    assert result.stdout.rstrip().endswith('the container command ran')

    # The credentials are installed, as root through sudo, before any
    # runtime starts.
    assert calls[0]['cmd'] == 'sudo'
    assert calls[0]['argv'] == ['-n', '/usr/local/lib/pm-agents/install-credentials']

    starts = [call for call in calls if call['cmd'] == 'pm2' and call['argv'][:1] == ['start']]
    # v9.2 Chat Panel REQ-03: the chat process starts beside the subscribers.
    assert [call['argv'] for call in starts] == [
        RUNTIME_START + ['--name', 'subscriber-alpha'] + RUNTIME_COMMAND,
        RUNTIME_START + ['--name', 'subscriber-gamma'] + RUNTIME_COMMAND,
        ['start', str(PM_AGENTS / 'chat' / 'chat-process.js'), '--name', 'chat'],
    ]
    _assert_the_chat_process_start(starts[-1], state)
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


def _assert_the_chat_process_start(call, state):
    """v9.2 Chat Panel REQ-03: the chat process runs each session through
    the chat launcher, with pm2's home, and no subscriber's variables."""
    env = call['env']
    assert env['VERTAIR_CHAT_LAUNCHER'] == str(PM_AGENTS / 'chat' / 'launch')
    assert env['PM2_HOME'] == str(state / 'pm2')
    for name in ('PROJECT_NAME', 'AGENT_CHANNEL_SUFFIXES', 'VERTAIR_SESSION_LAUNCHER'):
        assert name not in env


def test_the_entrypoint_starts_no_subscriber_and_only_the_chat_process_when_no_project_enables_a_pm_agent(tmp_path):
    result, calls, state = _run_entrypoint(tmp_path, [{'name': 'beta', 'agents': ['backend-agent']}])
    assert result.returncode == 0, result.stderr
    starts = [call for call in calls if call['cmd'] == 'pm2' and call['argv'][:1] == ['start']]
    # v9.2 Chat Panel REQ-03: the chat process starts even then.
    assert [call['argv'] for call in starts] == [
        ['start', str(PM_AGENTS / 'chat' / 'chat-process.js'), '--name', 'chat']]
    _assert_the_chat_process_start(starts[0], state)
    assert 'no runtime started' in result.stderr
    assert result.stdout.rstrip().endswith('the container command ran')


def test_the_entrypoint_refuses_a_project_name_that_is_not_a_plain_name(tmp_path):
    result, calls, _ = _run_entrypoint(tmp_path, [{'name': '../escape', 'agents': ['pm-drafting-agent']}])
    assert result.returncode != 0
    assert 'is not a plain name' in result.stderr
    assert not [call for call in calls if call['cmd'] == 'pm2' and call['argv'][:1] == ['start']]
    assert 'the container command ran' not in result.stdout


# ------------------------------------------------------ the credential copy

def _run_copy(tmp_path, library_files, harness_files, core_tokens=None, memory_files=None):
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
    if core_tokens is not None:
        (library_src / 'core-tokens').mkdir()
        for name, value in core_tokens.items():
            if isinstance(value, Path):
                (library_src / 'core-tokens' / name).symlink_to(value)
            else:
                (library_src / 'core-tokens' / name).write_text(value)
    if memory_files is not None:
        (tmp_path / 'memory').mkdir()
        for name, value in memory_files.items():
            if isinstance(value, Path):
                (tmp_path / 'memory' / name).symlink_to(value)
            else:
                (tmp_path / 'memory' / name).write_text(value)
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


def test_each_projects_core_token_is_copied_for_the_runtime_user_and_no_other(tmp_path):
    """Agent Runtime REQ-03 (C13): core-tokens/<project> becomes
    /run/secrets/core/<project>, owned by the user the runtime runs as, mode
    0400, in a 0755 directory, by the same six arguments; a link is never
    followed and a name that is not a plain project name is skipped."""
    elsewhere = tmp_path / 'elsewhere'
    elsewhere.write_text('a file the link points at\n')
    result, calls, library_dst, _ = _run_copy(
        tmp_path, {'pm-drafting-agent': 'drafting-token\n'}, {'HARNESS_CREDENTIAL': 'harness-value\n'},
        core_tokens={'alpha': 'alpha-token\n', 'beta-2': 'beta-token\n', 'linked': elsewhere, '.hidden': 'x\n',
                     'bad name': 'x\n'})
    assert result.returncode == 0, result.stderr
    core_dst = library_dst.parent / 'core'
    assert sorted(p.name for p in core_dst.iterdir()) == ['alpha', 'beta-2']
    assert stat.S_IMODE(core_dst.stat().st_mode) == 0o755
    for project, value in (('alpha', 'alpha-token\n'), ('beta-2', 'beta-token\n')):
        assert (core_dst / project).read_text() == value
        assert stat.S_IMODE((core_dst / project).stat().st_mode) == 0o400
        assert f'chown vertair {core_dst}/{project}.new' in calls
    # The library's copy is unaffected: the core-tokens directory is no agent.
    assert [p.name for p in library_dst.iterdir()] == ['pm-drafting-agent']


def test_a_start_with_no_core_tokens_directory_leaves_an_empty_core_secrets_directory(tmp_path):
    result, _, library_dst, _ = _run_copy(tmp_path, {}, {'HARNESS_CREDENTIAL': 'h\n'})
    assert result.returncode == 0, result.stderr
    core_dst = library_dst.parent / 'core'
    assert core_dst.is_dir() and list(core_dst.iterdir()) == []


def test_each_memory_credential_is_copied_for_its_agents_user_alone(tmp_path):
    """Agent Memory Query REQ-04: memory/<agent id>, beside the library
    source, becomes /run/secrets/memory/<agent id> under the library
    credential's rules, by the same six arguments."""
    result, calls, library_dst, _ = _run_copy(
        tmp_path, {'pm-drafting-agent': 'library-token\n'}, {'HARNESS_CREDENTIAL': 'harness-value\n'},
        memory_files={'pm-drafting-agent': 'drafting-memory\n', 'pm-adjudicating-agent': 'adjudicating-memory\n',
                      'refinement-agent': 'not a pm agent\n'})
    assert result.returncode == 0, result.stderr
    memory_dst = library_dst.parent / 'memory'
    assert sorted(p.name for p in memory_dst.iterdir()) == ['pm-adjudicating-agent', 'pm-drafting-agent']
    assert stat.S_IMODE(memory_dst.stat().st_mode) == 0o755
    for agent, value in (('pm-drafting-agent', 'drafting-memory\n'), ('pm-adjudicating-agent', 'adjudicating-memory\n')):
        assert (memory_dst / agent).read_text() == value
        assert stat.S_IMODE((memory_dst / agent).stat().st_mode) == 0o400
        assert f'chown {agent} {memory_dst}/{agent}.new' in calls
    # The two credentials do not mix.
    assert (library_dst / 'pm-drafting-agent').read_text() == 'library-token\n'
    assert 'drafting-memory' not in result.stdout + result.stderr


def test_a_missing_or_linked_memory_credential_is_reported_and_the_other_agents_is_copied(tmp_path):
    target = tmp_path / 'elsewhere'
    target.write_text('a file the link points at\n')
    result, _, library_dst, _ = _run_copy(
        tmp_path, {'pm-drafting-agent': 'library-token\n'}, {'HARNESS_CREDENTIAL': 'harness-value\n'},
        memory_files={'pm-drafting-agent': target, 'pm-adjudicating-agent': 'adjudicating-memory\n'})
    assert result.returncode == 0, result.stderr
    assert [p.name for p in (library_dst.parent / 'memory').iterdir()] == ['pm-adjudicating-agent']
    assert 'no memory credential for pm-drafting-agent' in result.stderr
    assert 'no memory credential for pm-adjudicating-agent' not in result.stderr


def test_a_start_with_no_memory_source_directory_still_copies_every_other_credential(tmp_path):
    result, _, library_dst, harness_dst = _run_copy(
        tmp_path, {'pm-drafting-agent': 'library-token\n'}, {'HARNESS_CREDENTIAL': 'harness-value\n'},
        core_tokens={'alpha': 'alpha-token\n'})
    assert result.returncode == 0, result.stderr
    assert list((library_dst.parent / 'memory').iterdir()) == []
    for agent in ('pm-drafting-agent', 'pm-adjudicating-agent'):
        assert f'no memory credential for {agent}' in result.stderr
    assert [p.name for p in library_dst.iterdir()] == ['pm-drafting-agent']
    assert [p.name for p in (library_dst.parent / 'core').iterdir()] == ['alpha']
    assert [p.name for p in harness_dst.iterdir()] == ['HARNESS_CREDENTIAL']


def test_the_install_passes_the_same_six_arguments_and_the_image_carries_tini():
    install = (PM_AGENTS / 'install-credentials').read_text()
    assert install.count('/usr/local/lib/pm-agents/copy-credentials') == 1
    assert ('exec /usr/local/lib/pm-agents/copy-credentials \\\n'
            '  /usr/local/lib/pm-agents/agents \\\n'
            '  /run/pm-agents-source/library /run/secrets/library \\\n'
            '  /run/pm-agents-source/harness /run/secrets/harness \\\n'
            '  "$(id -gn vertair)"') in install
    dockerfile = (PM_AGENTS / 'Dockerfile').read_text()
    assert re.search(r'^    tini$', dockerfile, re.M)
    assert 'subscriber.js' not in dockerfile + (PM_AGENTS / 'entrypoint').read_text()


def test_a_missing_or_linked_credential_is_reported_and_skipped(tmp_path):
    target = tmp_path / 'elsewhere'
    target.write_text('a file the link points at\n')
    result, _, library_dst, _ = _run_copy(tmp_path, {'pm-drafting-agent': target}, {})
    assert result.returncode == 0, result.stderr
    assert list(library_dst.iterdir()) == []
    assert 'no library credential for pm-drafting-agent' in result.stderr
    assert 'no library credential for pm-adjudicating-agent' in result.stderr
    assert 'no harness credential' in result.stderr


# ---------------------------------- the runtime, through a real dispatch

# Loaded before the runtime: the real createSnapshot, given the checkout's
# setup/ as its source because /agent-docs does not exist on this host.
PRELOAD = """
const snapshot = require(process.env.TEST_SNAPSHOT_MODULE);
const createSnapshot = snapshot.createSnapshot;
snapshot.createSnapshot = (options = {}) => createSnapshot({ source: process.env.TEST_AGENT_DOCS, ...options });
"""

# Core, as the runtime's own tests fake it: the thread routes in memory, a
# bearer token naming the project. The driver answers `ok` once a thread
# exists, so a dispatch never reaches the runtime before its thread does.
FAKE_CORE = SETUP / 'runtime' / 'test' / 'fake-core.js'
CORE_DRIVER = """
import readline from 'node:readline';
const { startFakeCore } = await import(process.argv[2]);
const project = process.argv[3];
const core = await startFakeCore();
const token = core.addProject(project);
console.log(JSON.stringify({ url: core.url, token }));
const lines = readline.createInterface({ input: process.stdin });
lines.on('line', (line) => {
  const [verb, id] = line.split(' ');
  if (verb === 'thread') core.addThread(id, project);
  console.log('ok');
});
lines.on('close', () => core.close().then(() => process.exit(0)));
"""

HARNESS_STAND_IN = """#!/usr/bin/env bash
# Records what the session was started with, as one JSON line.
prompt="$(cat)"
dispatch_dir="$(dirname "$VERTAIR_COMMONS_DIR")"
node -e '
  const fs = require("fs");
  const [record, prompt, dispatchDir] = process.argv.slice(1);
  const mode = p => (fs.statSync(p).mode & 0o7777).toString(8);
  const skills = dispatchDir + "/session-skills/.claude/skills";
  fs.appendFileSync(record, JSON.stringify({
    argv: process.argv.slice(4), prompt, env: process.env, umask: process.umask().toString(8),
    dispatchDirMode: mode(dispatchDir), stateMode: mode(dispatchDir + "/state"),
    definitionMode: mode(dispatchDir + "/modules/core/instructions/backend-agent.md"),
    dispatchDir, skills: fs.readdirSync(skills).filter(name => fs.existsSync(`${skills}/${name}/SKILL.md`)).sort(),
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

# The runtime starts every turn under `tini -s` (Agent Runtime REQ-13). This
# host has no `tini`, so the runtime's own tests' stand-in for it goes on the
# runtime's PATH, as their support file puts it on theirs.
INIT_STAND_IN_DIR = SETUP / 'runtime' / 'test' / 'fixtures' / 'init'

# `id -un` in the launcher names the agent's user; here it names the user
# the stand-in sudo was asked for.
ID_STAND_IN = """#!/usr/bin/env bash
if [ "$1" = -un ] && [ -n "${TEST_SESSION_USER:-}" ]; then echo "$TEST_SESSION_USER"; exit 0; fi
exec /usr/bin/id "$@"
"""




class Runtime:
    def __init__(self, tmp_path: Path, *, launcher: bool):
        self.project = f't4pm-{uuid.uuid4().hex[:10]}'
        url = urlparse(os.environ['REDIS_TEST_URL'])
        self.redis = redis_lib.Redis(host=url.hostname or 'localhost', port=url.port or 6379, decode_responses=True)
        driver = tmp_path / 'core-driver.mjs'
        driver.write_text(CORE_DRIVER)
        self.core = subprocess.Popen(['node', str(driver), str(FAKE_CORE), self.project],
                                     stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
        core = json.loads(self.core.stdout.readline())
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
        home, tmp = tmp_path / 'runtime-home', tmp_path / 'runtime-tmp'
        home.mkdir()
        tmp.mkdir()
        self.home, self.tmp = home, tmp
        env = {
            'PATH': f'{self.bin}:{INIT_STAND_IN_DIR}:{os.environ["PATH"]}',
            'NODE_PATH': subprocess.run(['npm', 'root', '-g'], capture_output=True, text=True,
                                        timeout=60, check=True).stdout.strip(),
            'PROJECT_NAME': self.project,
            'REDIS_HOST': url.hostname or 'localhost',
            'REDIS_PORT': str(url.port or 6379),
            'AGENT_CHANNEL_SUFFIXES': SUFFIXES,
            'VERTAIR_CORE_URL': core['url'],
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
            # The PM Agents container: the token is the file the install
            # copies to /run/secrets/core/<project>.
            token_dir = tmp_path / 'core-secrets'
            token_dir.mkdir()
            (token_dir / self.project).write_text(core['token'] + '\n')
            env['VERTAIR_CORE_TOKEN_DIR'] = str(token_dir)
            env['VERTAIR_SESSION_LAUNCHER'] = str(PM_AGENTS / 'session')
        else:
            env['VERTAIR_CORE_TOKEN'] = core['token']
        # The umask the entrypoint gives every runtime.
        self.proc = subprocess.Popen(
            ['node', '-r', str(preload), str(SETUP / 'runtime' / 'main.ts')], env=env,
            stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, preexec_fn=lambda: os.umask(0o027))
        self.output: list[str] = []
        self.partial = b''
        self._wait_for(lambda: sum('Consuming' in line for line in self.output) == 2, 60)

    def _read(self, timeout: float) -> None:
        ready, _, _ = select.select([self.proc.stdout], [], [], timeout)
        if ready:
            # Unbuffered: select sees only the pipe, so a line that readline
            # had already taken into its buffer would go unnoticed.
            *lines, self.partial = (self.partial + os.read(self.proc.stdout.fileno(), 65536)).split(b'\n')
            self.output.extend(line.decode() + '\n' for line in lines)

    def _wait_for(self, condition, timeout: float) -> None:
        deadline = time.monotonic() + timeout
        while not condition():
            if time.monotonic() > deadline or self.proc.poll() is not None:
                raise AssertionError('runtime output:\n' + ''.join(self.output))
            self._read(0.2)

    def dispatch(self, suffix: str, prompt: str) -> str:
        task_id = str(uuid.uuid4())
        self.core.stdin.write(f'thread {task_id}\n')
        self.core.stdin.flush()
        assert self.core.stdout.readline().strip() == 'ok'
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
        self.core.stdin.close()
        self.core.wait(timeout=15)
        keys = [f'vertair:gateway:{self.project}'] + [
            key for suffix in SUFFIXES.split(',')
            for key in (f'vertair:agent:{self.project}:{suffix}', f'vertair:agent:{self.project}:{suffix}:dead')]
        self.redis.delete(*keys)


@pytest.fixture
def pm_runtime(tmp_path):
    runtime = Runtime(tmp_path, launcher=True)
    yield runtime
    runtime.stop()


@pytest.fixture
def project_runtime(tmp_path):
    runtime = Runtime(tmp_path, launcher=False)
    yield runtime
    runtime.stop()


# The binding's tables (Agent Definitions REQ-09): the only place a harness
# tool or model is named, read here so this file names neither.
BINDING_TABLES = SETUP / 'binding' / 'tables.json'


def _tables() -> dict:
    return json.loads(BINDING_TABLES.read_text())


def _block(agent: str, model: str, tools: list[str], skills: list[str]) -> str:
    # One `Name: value` line per field, lists comma-separated; the runtime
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
PM_AGENT_SKILLS = ['a2a-submit', 'comment-threads', 'memory-query', 'requirements-first']


def test_each_pm_agent_session_runs_as_its_own_user_with_its_own_home(pm_runtime):
    """REQ-23 through the runtime's real dispatch path: each session is
    started through sudo as the user named for its agent, by the launcher,
    with a home and temporary directory under that agent's own directory,
    its own dispatch's skills (Concurrent Sessions REQ-04), and the harness's
    credential."""
    drafting = pm_runtime.dispatch('pm-drafting', _dispatch_prompt('pm-drafting-agent'))
    assert pm_runtime.status(drafting)['status'] == 'completed'
    adjudicating = pm_runtime.dispatch('pm-adjudicating', _dispatch_prompt('pm-adjudicating-agent'))
    assert pm_runtime.status(adjudicating)['status'] == 'completed'

    launcher = str(PM_AGENTS / 'session')
    # The binding's launch arguments (Agent Definitions REQ-09): the model on
    # every launch; the PM Agents are granted every tool the tool table maps,
    # so no harness tool is removed and no --disallowedTools is passed.
    model = _tables()['models']['standard']
    calls = pm_runtime.harness_calls()
    assert pm_runtime.sudo_calls() == [
        f'-n -u {agent} -- {launcher} {HARNESS} --print --dangerously-skip-permissions --model {model} '
        f'--add-dir={call["dispatchDir"]}/session-skills -'
        for call, agent in zip(calls, ['pm-drafting-agent', 'pm-adjudicating-agent'])
    ]

    assert [call['env']['VERTAIR_AGENT_ID'] for call in calls] == ['pm-drafting-agent', 'pm-adjudicating-agent']
    homes = set()
    for call, agent in zip(calls, ['pm-drafting-agent', 'pm-adjudicating-agent']):
        env = call['env']
        own = pm_runtime.sessions / agent / pm_runtime.project
        assert env['HOME'] == str(own / 'home')
        assert env['TMPDIR'] == str(own / 'tmp')
        assert env['HOME'] != str(pm_runtime.home)
        homes.add(env['HOME'])
        # The dispatch's effective skills, in the session's own dispatch
        # directory and not in its home: exactly the three Agent Migration
        # REQ-04 names, one of them (requirements-first) from the core
        # module's skills/ rather than the commons'.
        assert call['skills'] == PM_AGENT_SKILLS
        assert not (Path(env['HOME']) / '.claude' / 'skills').exists()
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


def test_a_dispatch_naming_no_agent_starts_no_session_in_the_pm_agents_container(pm_runtime):
    """REQ-23: the runtime's own user may run the launcher as either
    agent, so no session runs as it."""
    no_block = pm_runtime.dispatch('pm-drafting', 'A prompt with no dispatch block.')
    status = pm_runtime.status(no_block)
    assert status['status'] == 'failed'
    assert status['reason'] == 'invalid_message'
    assert 'does not open with a ## DISPATCH block' in status['diagnostic']
    # A block without its Agent id line is refused the same way.
    no_agent = pm_runtime.dispatch(
        'pm-drafting', '## DISPATCH\nModel: m\nTools: \nSkills: \n\nDo the task.')
    status = pm_runtime.status(no_agent)
    assert status['status'] == 'failed'
    assert status['reason'] == 'invalid_message'
    assert 'has no "Agent id" line' in status['diagnostic']
    assert pm_runtime.sudo_calls() == []
    assert pm_runtime.harness_calls() == []


def test_a_project_container_starts_the_harness_directly_as_before(project_runtime):
    """Without VERTAIR_SESSION_LAUNCHER (every project container), nothing
    changes: the harness starts directly, as the runtime's own user, with
    the runtime's home."""
    # Every dispatch carries the block (Agent Definitions REQ-09); this one
    # grants no tool, so the binding removes every harness tool the tool
    # table maps (REQ-08), in the table's order.
    tables = _tables()
    model = tables['models']['standard']
    task = project_runtime.dispatch(
        'pm-drafting', _block('pm-drafting-agent', model, [], []) + 'Do the task.')
    assert project_runtime.status(task)['status'] == 'completed'
    assert project_runtime.sudo_calls() == []
    (call,) = project_runtime.harness_calls()
    removed = list(dict.fromkeys(tool for tools in tables['tools'].values() for tool in tools))
    assert removed
    assert call['argv'] == ['--print', '--dangerously-skip-permissions', '--model', model,
                            f'--disallowedTools={",".join(removed)}',
                            f'--add-dir={call["dispatchDir"]}/session-skills', '-']
    assert call['env']['HOME'] == str(project_runtime.home)
    # The session's agent id is the block's.
    assert call['env']['VERTAIR_AGENT_ID'] == 'pm-drafting-agent'
