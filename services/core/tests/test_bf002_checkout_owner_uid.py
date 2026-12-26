"""
BF-002 (v7.0.1) — the project container's agent user and the librarian run
with the UID and GID that own the project checkout, on any host, with no
UID hard-coded in the node and python templates or in the librarian's
compose entry.

The chain is tested link by link, each through the code that runs in
production, with no daemon and no real user database:

1. `scripts/init-project.sh`, run end to end with `--config`, reads the
   checkout's owner and writes it into the project's compose file as the
   image's build args, and gives the harness subdirectory the same owner.
2. Each template's user-creation step, run as the shell its RUN executes,
   creates `vertair` with exactly those build args, and refuses a build
   without them.
3. `scripts/startup/derive-env.sh` writes the owner of `projects/` into
   core's `.env` under the names the librarian's `user:` interpolates.

A `stat` stand-in reports a fixed owner for the one directory under test
(any other path goes to the real `stat`), so the tests prove the owner is
read from that directory rather than from whoever runs them. The live half
of the item's Verify (an agent commits in /workspace, a librarian delivery
succeeds, on a host user other than 1000) is the orchestrator's.
"""

from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
from pathlib import Path

import pytest

REPO_ROOT = Path(__file__).resolve().parents[3]
INIT_PROJECT = REPO_ROOT / 'scripts' / 'init-project.sh'
DERIVE_ENV = REPO_ROOT / 'scripts' / 'startup' / 'derive-env.sh'
TEMPLATES = REPO_ROOT / 'Docker Templates'
CORE_COMPOSE = REPO_ROOT / 'services' / 'core' / 'docker-compose.yml'

FAKE_UID, FAKE_GID = '4321', '8765'
REAL_STAT = shutil.which('stat')


def fake_stat(bin_dir: Path, owned_path: Path, extra=None) -> None:
    """`stat` that reports FAKE_UID/FAKE_GID for `owned_path` only, and the
    given (uid, gid) for each path in `extra` ({path: (uid, gid)})."""
    stub = bin_dir / 'stat'
    owners = {owned_path: (FAKE_UID, FAKE_GID), **(extra or {})}
    cases = ''.join(
        f'if [[ "${{@: -1}}" == "{path}" ]]; then\n'
        '  case "$2" in\n'
        f'    %u) echo {uid}; exit 0;;\n'
        f'    %g) echo {gid}; exit 0;;\n'
        '  esac\n'
        'fi\n'
        for path, (uid, gid) in owners.items()
    )
    stub.write_text(
        '#!/usr/bin/env bash\n'
        + cases +
        f'exec {REAL_STAT} "$@"\n'
    )
    stub.chmod(0o755)


# --- 1. init-project.sh ------------------------------------------------------

def run_init_project(tmp_path):
    bin_dir = tmp_path / 'bin'
    bin_dir.mkdir()
    projects = tmp_path / 'projects'
    projects.mkdir()
    projects_config = tmp_path / 'projects.json'
    projects_config.write_text(json.dumps({'projects': []}))
    platform_config = tmp_path / 'platform.config.json'
    platform_config.write_text(json.dumps({
        'schemaVersion': 2, 'authMethod': 'api-key',
        'project': {'name': 'platform-project', 'type': 'web', 'stack': 'node-express'},
        'repository': {'url': 'https://github.com/an-org/a-repo.git'},
    }))
    config = tmp_path / 'config.json'
    config.write_text(json.dumps({
        'schemaVersion': 2,
        'project': {'name': 'uid-project', 'type': 'web', 'stack': 'node-express'},
    }))
    docker_log = tmp_path / 'docker-argv.log'
    docker_log.write_text('')
    # docker: the harness volume exists, and every call is logged.
    (bin_dir / 'docker').write_text(
        '#!/usr/bin/env bash\n'
        f'printf "%s\\n" "$*" >> {docker_log}\n'
        'exit 0\n'
    )
    (bin_dir / 'docker').chmod(0o755)
    # chown: the trees directory goes to the checkout's owner, which these
    # tests make up, so the real one would refuse.
    (bin_dir / 'chown').write_text('#!/usr/bin/env bash\nexit 0\n')
    (bin_dir / 'chown').chmod(0o755)
    checkout = projects / 'uid-project' / 'src'
    fake_stat(bin_dir, checkout)
    env = {
        **os.environ,
        'PATH': f'{bin_dir}:{os.environ["PATH"]}',
        'VERTAIR_PROJECTS_DIR': str(projects),
        'VERTAIR_PROJECTS_CONFIG': str(projects_config),
        'HQ_ENV': str(tmp_path / 'nonexistent.env'),
        'VERTAIR_CONFIG_FILE': str(platform_config),
    }
    result = subprocess.run(
        ['bash', str(INIT_PROJECT), '--config', str(config)],
        cwd=REPO_ROOT, env=env, input='\ny\n',
        capture_output=True, text=True, timeout=120,
    )
    return result, projects / 'uid-project', docker_log.read_text().splitlines()


def test_init_project_builds_the_agent_user_as_the_checkouts_owner(tmp_path):
    result, project_dir, _ = run_init_project(tmp_path)
    assert result.returncode == 0, result.stderr + result.stdout
    compose = (project_dir / 'docker-compose.yml').read_text()
    build = re.search(r'\n    build:\n((?:      .*\n)+)', compose)
    assert build, compose
    assert re.search(r'^      context: \.$', build.group(1), re.M)
    assert re.search(rf'^        VERTAIR_UID: "{FAKE_UID}"$', build.group(1), re.M)
    assert re.search(rf'^        VERTAIR_GID: "{FAKE_GID}"$', build.group(1), re.M)


def test_init_project_gives_the_harness_subdirectory_the_same_owner(tmp_path):
    result, _, docker_calls = run_init_project(tmp_path)
    assert result.returncode == 0, result.stderr + result.stdout
    (run,) = [c for c in docker_calls if c.startswith('run ') and ' chown ' in c]
    assert f'chown {FAKE_UID}:{FAKE_GID} ' in run
    assert run.endswith(' uid-project')
    assert f'owned by {FAKE_UID}:{FAKE_GID}' in result.stdout


# --- 2. the templates' user-creation step -----------------------------------

def user_step(template: str) -> str:
    """The template's RUN that creates `vertair`, as the shell body it runs."""
    lines = (TEMPLATES / template).read_text().splitlines()
    start = next(i for i, l in enumerate(lines) if l.startswith('RUN : "${VERTAIR_UID'))
    body = []
    for line in lines[start:]:
        body.append(line)
        if not line.endswith('\\'):
            break
    return '\n'.join(body)[len('RUN '):]


def run_user_step(tmp_path, template, build_args):
    bin_dir = tmp_path / 'bin'
    bin_dir.mkdir()
    log = tmp_path / 'calls.log'
    log.write_text('')
    for name in ('deluser', 'delgroup', 'addgroup', 'adduser', 'groupadd', 'useradd'):
        (bin_dir / name).write_text(f'#!/bin/sh\necho "{name} $*" >> {log}\n')
        (bin_dir / name).chmod(0o755)
    # getent: only gid 0 exists, as in any base image.
    (bin_dir / 'getent').write_text('#!/bin/sh\n[ "$1" = group ] && [ "$2" = 0 ] && echo root:x:0: && exit 0\nexit 2\n')
    (bin_dir / 'getent').chmod(0o755)
    env = {'PATH': f'{bin_dir}:{os.environ["PATH"]}', **build_args}
    result = subprocess.run(['sh', '-c', user_step(template)], env=env,
                            capture_output=True, text=True, timeout=30)
    return result, log.read_text().splitlines()


@pytest.mark.parametrize('template', ['Dockerfile-node.template', 'Dockerfile-python.template'])
def test_template_declares_the_build_args_and_hard_codes_no_uid(template):
    text = (TEMPLATES / template).read_text()
    assert 'ARG VERTAIR_UID\n' in text and 'ARG VERTAIR_GID\n' in text
    assert not re.search(r'-u 100[01]\b', text)


def test_node_template_creates_vertair_with_the_build_args(tmp_path):
    # GID 54321 is in no base image's /etc/group, so a group is created for it.
    result, calls = run_user_step(tmp_path, 'Dockerfile-node.template',
                                  {'VERTAIR_UID': FAKE_UID, 'VERTAIR_GID': '54321'})
    assert result.returncode == 0, result.stderr
    assert 'deluser node' in calls
    assert 'addgroup -g 54321 vertair' in calls
    assert f'adduser -D -u {FAKE_UID} -G vertair vertair' in calls


def test_node_template_reuses_an_existing_group_with_the_gid(tmp_path):
    # GID 0 is in every /etc/group (root), so no group is created.
    result, calls = run_user_step(tmp_path, 'Dockerfile-node.template',
                                  {'VERTAIR_UID': FAKE_UID, 'VERTAIR_GID': '0'})
    assert result.returncode == 0, result.stderr
    assert not [c for c in calls if c.startswith('addgroup')]
    assert f'adduser -D -u {FAKE_UID} -G root vertair' in calls


def test_python_template_creates_vertair_with_the_build_args(tmp_path):
    result, calls = run_user_step(tmp_path, 'Dockerfile-python.template',
                                  {'VERTAIR_UID': FAKE_UID, 'VERTAIR_GID': FAKE_GID})
    assert result.returncode == 0, result.stderr
    assert f'groupadd -g {FAKE_GID} vertair' in calls
    assert f'useradd -m -u {FAKE_UID} -g {FAKE_GID} vertair' in calls


def test_python_template_reuses_an_existing_group_with_the_gid(tmp_path):
    result, calls = run_user_step(tmp_path, 'Dockerfile-python.template',
                                  {'VERTAIR_UID': FAKE_UID, 'VERTAIR_GID': '0'})
    assert result.returncode == 0, result.stderr
    assert not [c for c in calls if c.startswith('groupadd')]
    assert f'useradd -m -u {FAKE_UID} -g 0 vertair' in calls


@pytest.mark.parametrize('template', ['Dockerfile-node.template', 'Dockerfile-python.template'])
def test_a_build_without_the_args_stops_before_creating_any_user(tmp_path, template):
    result, calls = run_user_step(tmp_path, template, {})
    assert result.returncode != 0
    assert 'VERTAIR_UID' in result.stderr
    assert calls == []


# --- 3. derive-env.sh and the librarian --------------------------------------

PLATFORM_ENV = '\n'.join([
    'ANTHROPIC_API_KEY=sk-ant-test-not-a-real-key',
    'GH_TOKEN=github_pat_test_not_a_real_token',
    'VERTAIR_ADMIN_USER=operator',
    'VERTAIR_ADMIN_EMAIL=operator@example.invalid',
    'VERTAIR_ADMIN_PASSWORD=a-test-only-password',
    'PGPASSWORD=a-test-only-pg-password',
    'DJANGO_SECRET_KEY=a-test-only-django-key',
    'MEMORY_PGPASSWORD=a-test-only-memory-pg-password',
    'MEMORY_DJANGO_SECRET_KEY=a-test-only-memory-django-key',
]) + '\n'


def run_derive_env(tmp_path, with_projects_dir=True, project_owners=None):
    """`project_owners`: {project name: (uid, gid)} reported for its src/."""
    root = tmp_path / 'root'
    for d in ('services/core', 'services/scrummaster', 'services/memory'):
        (root / d).mkdir(parents=True)
    (root / '.env').write_text(PLATFORM_ENV)
    # derive-env.sh reads the authentication method through load_decisions,
    # which runs the config validator out of $VERTAIR_ROOT/setup (v8.1 L-6).
    (root / 'vertair.config.json').write_text(json.dumps({
        'schemaVersion': 2,
        'authMethod': 'api-key',
        'project': {'name': 'acceptance-project', 'type': 'web', 'stack': 'node-express'},
        'repository': {'url': 'https://github.com/an-org/a-repo.git'},
    }))
    (root / 'setup').symlink_to(REPO_ROOT / 'setup')
    shutil.copy(REPO_ROOT / '.env.template', root / '.env.template')
    shutil.copy(REPO_ROOT / 'services' / 'scrummaster' / '.env.example',
                root / 'services' / 'scrummaster' / '.env.example')
    owned = root / 'projects' if with_projects_dir else root
    if with_projects_dir:
        owned.mkdir()
    bin_dir = tmp_path / 'bin'
    bin_dir.mkdir()
    extra = {}
    for name, owner in (project_owners or {}).items():
        src = root / 'projects' / name / 'src'
        src.mkdir(parents=True)
        extra[src] = owner
    fake_stat(bin_dir, owned, extra)
    env = {**os.environ, 'PATH': f'{bin_dir}:{os.environ["PATH"]}',
           'VERTAIR_ROOT': str(root), 'VERTAIR_STATE_DIR': str(root / '.vertair')}
    result = subprocess.run(['bash', str(DERIVE_ENV)], env=env,
                            capture_output=True, text=True, timeout=60)
    derived = {}
    core_env = root / 'services' / 'core' / '.env'
    if core_env.exists():
        for line in core_env.read_text().splitlines():
            if line and not line.startswith('#') and '=' in line:
                k, v = line.split('=', 1)
                derived[k] = v
    return result, derived


def librarian_user_vars():
    """The two variables the librarian's `user:` interpolates, in order."""
    compose = CORE_COMPOSE.read_text()
    block = re.search(r'\n  librarian:\n((?:    .*\n|\s*\n)+)', compose).group(1)
    (user,) = re.findall(r'^    user: "(.*)"$', block, re.M)
    names = re.findall(r'\$\{([A-Z_]+)(?::\?[^}]*)?\}', user)
    assert re.fullmatch(r'\$\{[^}]+\}:\$\{[^}]+\}', user), user
    return names


def test_librarian_user_is_interpolated_not_hard_coded():
    names = librarian_user_vars()
    assert len(names) == 2
    assert 'user: "1000:1000"' not in CORE_COMPOSE.read_text()


def test_derive_env_writes_the_projects_owner_under_the_librarians_names(tmp_path):
    result, derived = run_derive_env(tmp_path)
    assert result.returncode == 0, result.stderr
    uid_var, gid_var = librarian_user_vars()
    assert derived[uid_var] == FAKE_UID
    assert derived[gid_var] == FAKE_GID


def test_derive_env_falls_back_to_the_checkouts_owner_before_projects_exists(tmp_path):
    result, derived = run_derive_env(tmp_path, with_projects_dir=False)
    assert result.returncode == 0, result.stderr
    uid_var, gid_var = librarian_user_vars()
    assert (derived[uid_var], derived[gid_var]) == (FAKE_UID, FAKE_GID)


def test_derive_env_warns_when_a_project_checkout_owner_differs(tmp_path):
    result, derived = run_derive_env(tmp_path, project_owners={
        'skewed': ('1000', '1000'), 'matching': (FAKE_UID, FAKE_GID)})
    assert result.returncode == 0, result.stderr  # warns, keeps starting
    assert 'projects/skewed/src is owned by 1000:1000' in result.stderr
    assert f'projects/ is owned by {FAKE_UID}:{FAKE_GID}' in result.stderr
    assert f'chown -R {FAKE_UID}:{FAKE_GID} projects/skewed' in result.stderr
    assert 'matching' not in result.stderr
    assert derived[librarian_user_vars()[0]] == FAKE_UID  # output unchanged


def test_derive_env_is_silent_when_every_checkout_owner_matches(tmp_path):
    result, _ = run_derive_env(tmp_path, project_owners={
        'a': (FAKE_UID, FAKE_GID), 'b': (FAKE_UID, FAKE_GID)})
    assert result.returncode == 0, result.stderr
    assert 'WARNING' not in result.stderr
