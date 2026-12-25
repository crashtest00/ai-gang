"""
BF-063 — `scripts/init-project.sh` refuses a project checkout owned by root.

The project image creates its `vertair` user with the checkout owner's UID
(BF-002). For a root-owned checkout that UID is 0, which root already holds
in every base image, so the image build used to fail later with the user
tool's bare duplicate-UID error and nothing named the cause. The script now
stops first, naming the checkout, its owner and the `chown` that fixes it,
before it writes anything into the checkout or calls Docker for anything
but the harness-volume preflight.

Run end to end with `--config`, with no daemon: a `docker` stand-in logs
every call, and a `stat` stand-in reports a fixed owner for the paths under
test only (any other path goes to the real `stat`), so the tests do not
depend on who runs them.
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[3]
INIT_PROJECT = REPO_ROOT / 'scripts' / 'init-project.sh'
REAL_STAT = shutil.which('stat')
PROJECT = 'root-project'


def fake_stat(bin_dir: Path, owners: dict) -> None:
    """`stat` that reports (uid, gid) for each path in `owners`."""
    cases = ''.join(
        f'if [[ "${{@: -1}}" == "{path}" ]]; then\n'
        '  case "$2" in\n'
        f'    %u) echo {uid}; exit 0;;\n'
        f'    %g) echo {gid}; exit 0;;\n'
        '  esac\n'
        'fi\n'
        for path, (uid, gid) in owners.items()
    )
    stub = bin_dir / 'stat'
    stub.write_text('#!/usr/bin/env bash\n' + cases + f'exec {REAL_STAT} "$@"\n')
    stub.chmod(0o755)


def run_init_project(tmp_path, checkout_owner, projects_owner=None, extra_env=None):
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
        'project': {'name': PROJECT, 'type': 'web', 'stack': 'node-express'},
    }))
    docker_log = tmp_path / 'docker-argv.log'
    docker_log.write_text('')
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
    checkout = projects / PROJECT / 'src'
    owners = {checkout: checkout_owner}
    if projects_owner is not None:
        owners[projects] = projects_owner
    fake_stat(bin_dir, owners)
    env = {
        **os.environ,
        'PATH': f'{bin_dir}:{os.environ["PATH"]}',
        'VERTAIR_PROJECTS_DIR': str(projects),
        'VERTAIR_PROJECTS_CONFIG': str(projects_config),
        'HQ_ENV': str(tmp_path / 'nonexistent.env'),
        'VERTAIR_CONFIG_FILE': str(platform_config),
        **(extra_env or {}),
    }
    for name in ('SUDO_UID', 'SUDO_GID'):
        if name not in (extra_env or {}):
            env.pop(name, None)
    result = subprocess.run(
        ['bash', str(INIT_PROJECT), '--config', str(config)],
        cwd=REPO_ROOT, env=env, input='\ny\n',
        capture_output=True, text=True, timeout=120,
    )
    return result, projects / PROJECT, docker_log.read_text().splitlines()


def test_a_root_owned_checkout_is_refused_naming_the_checkout_and_its_owner(tmp_path):
    result, project_dir, _ = run_init_project(tmp_path, ('0', '0'), ('4321', '8765'))
    assert result.returncode != 0, result.stdout
    checkout = project_dir / 'src'
    assert f'the project checkout {checkout} is owned by 0:0 (root)' in result.stderr
    assert 'duplicate-UID' in result.stderr


def test_the_refusal_names_the_chown_to_the_owner_of_projects(tmp_path):
    result, project_dir, _ = run_init_project(tmp_path, ('0', '0'), ('4321', '8765'))
    assert f'Fix: sudo chown -R 4321:8765 "{project_dir / "src"}"' in result.stderr


def test_the_chown_falls_back_to_the_sudo_user_when_projects_is_root_owned(tmp_path):
    result, project_dir, _ = run_init_project(
        tmp_path, ('0', '0'), ('0', '0'),
        extra_env={'SUDO_UID': '2468', 'SUDO_GID': '1357'})
    assert result.returncode != 0
    assert f'Fix: sudo chown -R 2468:1357 "{project_dir / "src"}"' in result.stderr


def test_a_root_owned_checkout_stops_before_any_build_or_write(tmp_path):
    result, project_dir, docker_calls = run_init_project(tmp_path, ('0', '0'), ('4321', '8765'))
    assert result.returncode != 0
    # Only the harness-volume preflight reached Docker: no build, no run.
    assert docker_calls and all(c.startswith('volume inspect ') for c in docker_calls), docker_calls
    assert not (project_dir / 'docker-compose.yml').exists()
    assert not (project_dir / '.env').exists()
    assert not (project_dir / '.vertair-config-identity.json').exists()
    assert list((project_dir / 'src').iterdir()) == []


def test_a_checkout_owned_by_root_group_but_not_root_user_is_accepted(tmp_path):
    result, project_dir, _ = run_init_project(tmp_path, ('4321', '0'), ('4321', '8765'))
    assert result.returncode == 0, result.stderr + result.stdout
    assert 'owned by' not in result.stderr
    compose = (project_dir / 'docker-compose.yml').read_text()
    assert 'VERTAIR_UID: "4321"' in compose
    assert 'VERTAIR_GID: "0"' in compose
