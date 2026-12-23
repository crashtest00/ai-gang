"""
Agent Discovery REQ-02's offline half: every Core service that reads the
roster has the installed modules at `/agent-docs/modules`, read-only, so every
reader finds them at the path `VERTAIR_MODULES_PATH` defaults to. Read from
the compose file as the acceptance says, in the manner of
`test_library_access_compose.py`. The `ls` inside a running service is
deferred to v10.2 (build brief, Finding 2).

The services are those that mount the project configuration at `/app/config`
(they load the registry) and the one that mounts `setup` whole at
`/agent-docs`, which holds `modules` already.
"""

from __future__ import annotations

import re
from pathlib import Path

from tests.test_library_access_compose import CORE_COMPOSE, _services

MODULES_MOUNT = '../../setup/modules:/agent-docs/modules:ro'
SETUP_MOUNT = '../../setup:/agent-docs:ro'
CONFIG_MOUNT = '../scrummaster/config:/app/config:ro'


def _volume_lines(block: str) -> list[str]:
    return re.findall(r'^      - (\S+)$', block, re.M)


def test_every_service_that_mounts_the_project_configuration_also_has_the_modules():
    services = _services()
    reading = {name: block for name, block in services.items() if CONFIG_MOUNT in _volume_lines(block)}
    # migrate, api, relay, consumers and the librarian-side service that
    # loads the registry, plus the PM Agents container.
    assert len(reading) >= 6, sorted(reading)
    for name, block in reading.items():
        mounts = _volume_lines(block)
        assert MODULES_MOUNT in mounts or SETUP_MOUNT in mounts, f'{name} cannot read /agent-docs/modules'


def test_the_five_services_that_mount_only_the_configuration_mount_the_modules_read_only():
    services = _services()
    config_only = [name for name, block in services.items()
                   if CONFIG_MOUNT in _volume_lines(block) and SETUP_MOUNT not in _volume_lines(block)]
    assert len(config_only) == 5, config_only
    for name in config_only:
        assert _volume_lines(services[name]).count(MODULES_MOUNT) == 1, name


def test_the_modules_mount_names_the_checkouts_setup_modules_directory():
    compose_dir = CORE_COMPOSE.parent
    assert (compose_dir / '../../setup/modules/core/package.json').resolve().is_file()
    assert Path(compose_dir / MODULES_MOUNT.split(':')[0]).resolve() == (compose_dir / '../../setup/modules').resolve()


def test_no_service_names_the_retired_catalog_path():
    text = CORE_COMPOSE.read_text()
    assert 'AGENTS_CATALOG_PATH' not in text and 'agents.json' not in text
