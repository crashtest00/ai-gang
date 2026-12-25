"""
BF-072: core-postgres takes its credentials from services/core/.env, whatever
the caller's environment holds.

Compose resolves a `${PGUSER}` in the compose file from the calling shell's
environment before .env, so a caller exporting other PG* values used to start
core-postgres with a credential core-api does not hold. The fix reads the
credentials only through `env_file` (read as written, never overridden by the
caller) and maps PG* to the image's POSTGRES_* inside the container.

Needs no service, no database and no .env file: the compose text is read
directly, and the entrypoint's command is run against a stub of the image's
docker-entrypoint.sh.
"""

from __future__ import annotations

import json
import re
import stat
import subprocess
import sys
import tempfile
from pathlib import Path

SOURCE_ROOT = Path(__file__).resolve().parents[3]
CORE_COMPOSE = SOURCE_ROOT / 'services' / 'core' / 'docker-compose.yml'


def _postgres_block() -> str:
    text = CORE_COMPOSE.read_text()
    body = text[text.index('\nservices:\n') + len('\nservices:\n'):text.index('\nnetworks:\n')]
    blocks = re.split(r'^  ([a-z][a-z0-9-]*):\n', body, flags=re.M)
    return dict(zip(blocks[1::2], blocks[2::2]))['core-postgres']


def _code_lines(block: str) -> list[str]:
    return [line for line in block.splitlines() if not line.lstrip().startswith('#')]


def _entrypoint() -> list[str]:
    for line in _code_lines(_postgres_block()):
        if line.strip().startswith('entrypoint:'):
            # Compose turns `$$` into a literal `$` once interpolation is done.
            return [arg.replace('$$', '$') for arg in json.loads(line.split(':', 1)[1])]
    raise AssertionError('core-postgres has no entrypoint')


def _run_entrypoint(env: dict[str, str]) -> subprocess.CompletedProcess:
    with tempfile.TemporaryDirectory() as bindir:
        stub = Path(bindir) / 'docker-entrypoint.sh'
        stub.write_text(
            '#!/bin/sh\n'
            'echo "POSTGRES_USER=$POSTGRES_USER"\n'
            'echo "POSTGRES_PASSWORD=$POSTGRES_PASSWORD"\n'
            'echo "POSTGRES_DB=$POSTGRES_DB"\n'
            'echo "ARGS=$*"\n'
        )
        stub.chmod(stub.stat().st_mode | stat.S_IXUSR)
        entrypoint = _entrypoint()
        assert entrypoint[0] == 'sh'
        return subprocess.run(
            [*entrypoint, 'postgres'],
            env={'PATH': f'{bindir}:/usr/bin:/bin', **env},
            capture_output=True, text=True, timeout=30,
        )


def test_core_postgres_interpolates_nothing_from_the_callers_environment():
    # A single `$` followed by `{` or a name is Compose interpolation; `$$` is not.
    interpolated = [
        line for line in _code_lines(_postgres_block())
        if re.search(r'(?<!\$)\$(?!\$)(\{|[A-Za-z_])', line.replace('$$', ''))
    ]
    assert interpolated == []


def test_core_postgres_reads_its_credentials_from_env_file_only():
    code = '\n'.join(_code_lines(_postgres_block()))
    assert re.search(r'^    env_file: \.env$', code, re.M)
    assert 'environment:' not in code
    assert '"postgres"' in code  # the image's CMD, cleared by the entrypoint


def test_healthcheck_reads_the_containers_pg_values():
    test_line = next(line for line in _code_lines(_postgres_block()) if 'pg_isready' in line)
    assert '$${PGUSER}' in test_line and '$${PGDATABASE}' in test_line


def test_entrypoint_maps_env_file_values_to_postgres_and_starts_the_server():
    result = _run_entrypoint({'PGUSER': 'core', 'PGPASSWORD': 'secret', 'PGDATABASE': 'workitems'})
    assert result.returncode == 0, result.stderr
    assert result.stdout.splitlines() == [
        'POSTGRES_USER=core',
        'POSTGRES_PASSWORD=secret',
        'POSTGRES_DB=workitems',
        'ARGS=postgres',
    ]


def test_entrypoint_refuses_to_start_when_a_credential_is_missing():
    for missing in ('PGUSER', 'PGPASSWORD', 'PGDATABASE'):
        env = {'PGUSER': 'core', 'PGPASSWORD': 'secret', 'PGDATABASE': 'workitems'}
        del env[missing]
        result = _run_entrypoint(env)
        assert result.returncode != 0, missing
        assert 'POSTGRES_USER=' not in result.stdout, missing
        assert f'{missing}: missing from services/core/.env' in result.stderr, missing


if __name__ == '__main__':  # runnable without pytest or Core's conftest
    for name, fn in list(globals().items()):
        if name.startswith('test_') and callable(fn):
            fn()
            print(f'PASS {name}')
    sys.exit(0)
