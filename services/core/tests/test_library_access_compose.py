"""
v8.0 Agent Document Access REQ-01 (only the PM Agents container mounts the
library besides Core) and REQ-02 (the git portion's volumes and who mounts
them read-write), read from the compose files as the acceptance says, and
the PM Agents image (built as a project image is, starting no subscriber).

The live halves (a read-only error from a shell in the PM Agents container,
no library path in a project container) are run against real containers by
the release's verification, not here.
"""

from __future__ import annotations

import re
from pathlib import Path

SOURCE_ROOT = Path(__file__).resolve().parents[3]
CORE_COMPOSE = SOURCE_ROOT / 'services' / 'core' / 'docker-compose.yml'
PM_AGENTS = SOURCE_ROOT / 'services' / 'pm-agents'
NODE_TEMPLATE = SOURCE_ROOT / 'Docker Templates' / 'Dockerfile-node.template'

ARTIFACT_ROOT = '/var/lib/vertair/artifacts'
GIT_SUBPATH = f'{ARTIFACT_ROOT}/git'
WORK_ROOT = '/var/lib/vertair/library-work'


def _services() -> dict[str, str]:
    text = CORE_COMPOSE.read_text()
    body = text[text.index('\nservices:\n') + len('\nservices:\n'):text.index('\nnetworks:\n')]
    blocks = re.split(r'^  ([a-z][a-z0-9-]*):\n', body, flags=re.M)
    return {blocks[i]: blocks[i + 1] for i in range(1, len(blocks), 2)}


def _mounts(block: str) -> list[str]:
    return re.findall(r'^      - ((?:\.\./|[a-z][a-z0-9-]*:)\S*)$', block, re.M)


def _volume_mounts(volume: str) -> dict[str, list[str]]:
    found = {}
    for name, block in _services().items():
        hits = [m for m in _mounts(block) if m.startswith(f'{volume}:')]
        if hits:
            found[name] = hits
    return found


def _compose_like_files():
    yield from SOURCE_ROOT.glob('**/docker-compose*.yml')
    yield from (SOURCE_ROOT / 'Docker Templates').glob('*.template')
    yield SOURCE_ROOT / 'scripts' / 'init-project.sh'


# --------------------------------------------------------------------- REQ-01

def test_artifact_data_is_mounted_by_api_the_librarian_read_only_and_pm_agents_only():
    assert _volume_mounts('artifact-data') == {
        'api': [f'artifact-data:{ARTIFACT_ROOT}'],
        'librarian': [f'artifact-data:{ARTIFACT_ROOT}:ro'],
        'pm-agents': [f'artifact-data:{ARTIFACT_ROOT}'],
    }


def test_no_other_compose_file_or_project_template_mounts_the_library():
    """A project container (any Refinement or build agent) has no library
    path: no project compose file, template or generator names a library
    volume."""
    offenders = [str(p.relative_to(SOURCE_ROOT)) for p in _compose_like_files()
                 if 'node_modules' not in p.parts and p != CORE_COMPOSE
                 and re.search(r'artifact-data|library-main|library-work|/var/lib/vertair/artifacts', p.read_text())]
    assert offenders == []


# --------------------------------------------------------------------- REQ-02

def test_main_is_read_write_only_in_api_and_read_only_at_the_git_subpath_elsewhere():
    mounts = _volume_mounts('library-main')
    assert mounts.pop('api') == [f'library-main:{GIT_SUBPATH}']
    assert mounts.pop('librarian') == [f'library-main:{GIT_SUBPATH}:ro']
    assert mounts.pop('pm-agents') == [f'library-main:{GIT_SUBPATH}:ro']
    # Core's reconcile container (REQ-19, piece B) is the one other reader.
    assert set(mounts) <= {'library-reconcile'}
    assert all(m.endswith(':ro') for hits in mounts.values() for m in hits)


def test_the_working_tree_is_read_write_in_api_and_pm_agents_only():
    assert _volume_mounts('library-work') == {
        'api': [f'library-work:{WORK_ROOT}'],
        'pm-agents': [f'library-work:{WORK_ROOT}'],
    }


def test_the_git_mount_point_exists_before_the_read_only_librarian_starts():
    """``api``'s read-write mount of ``main`` at ``git/`` makes the mount
    point on artifact-data; the librarian, whose artifact-data mount is
    read-only, starts after it."""
    librarian = _services()['librarian']
    assert re.search(r'^      api:\n        condition: service_started$', librarian, re.M)


def test_the_volumes_are_declared():
    volumes = CORE_COMPOSE.read_text().split('\nvolumes:\n', 1)[1]
    for name in ('artifact-data', 'library-main', 'library-work'):
        assert re.search(rf'^  {name}:$', volumes, re.M), name


# ----------------------------------------------------- the PM Agents container

def test_pm_agents_mounts_setup_read_only_and_its_credentials_read_only():
    block = _services()['pm-agents']
    mounts = _mounts(block)
    assert '../../setup:/agent-docs:ro' in mounts  # INV-03
    # v8.1 PM Agents REQ-23: the credentials directory is mounted beneath a
    # directory only root can enter, and each agent's token is copied for
    # that agent's user alone (tests/test_pm_agents_container.py).
    assert '../pm-agents/credentials:/run/pm-agents-source/library:ro' in mounts
    assert set(mounts) == {
        '../../setup:/agent-docs:ro', f'artifact-data:{ARTIFACT_ROOT}', f'library-main:{GIT_SUBPATH}:ro',
        f'library-work:{WORK_ROOT}', '../pm-agents/credentials:/run/pm-agents-source/library:ro',
        # v8.1 PM Agents REQ-02 (the project configuration) and REQ-23 (the
        # harness's credential, beside the agents').
        '../scrummaster/config:/app/config:ro', '../pm-agents/harness:/run/pm-agents-source/harness:ro',
        # v8.2 Shovel Ready Audit Story REQ-05's precondition: the code
        # repositories' list and read credential, beneath the same directory.
        '../pm-agents/code:/run/pm-agents-source/code:ro',
        # Know 2 Agent Memory Query REQ-04: the PM Agents' memory
        # credentials, beneath the same directory.
        '../pm-agents/memory-credentials:/run/pm-agents-source/memory:ro'}


def test_pm_agents_runs_as_interpolated_ids_that_api_shares_the_library_with():
    services = _services()
    block = services['pm-agents']
    (user,) = re.findall(r'^    user: "(.*)"$', block, re.M)
    uid_var, gid_var = re.findall(r'\$\{([A-Z_]+)(?::\?[^}]*)?\}', user)
    assert re.fullmatch(r'\$\{[^}]+\}:\$\{[^}]+\}', user)
    assert re.search(rf'VERTAIR_UID: "\$\{{{uid_var}[:?}}]', block)
    assert re.search(rf'VERTAIR_GID: "\$\{{{gid_var}[:?}}]', block)
    assert re.search(rf'^      - LIBRARY_GID=\$\{{{gid_var}[:?}}]', services['api'], re.M)
    assert re.search(rf'^      - LIBRARY_WORK_ROOT={WORK_ROOT}$', services['api'], re.M)
    assert re.search(r'^      context: \.\./pm-agents$', block, re.M)
    assert not re.search(r'^    env_file:', block, re.M)  # Core's .env holds its database credentials


def test_api_prepares_the_volumes_before_gunicorn():
    api = _services()['api']
    assert re.search(r'^    entrypoint: \["sh", "-c", "python manage.py prepare_library_volumes && exec', api, re.M)
    assert re.search(r'^    command: gunicorn core\.wsgi:application ', api, re.M)


def test_the_image_is_the_node_template_with_its_own_entrypoint():
    image = (PM_AGENTS / 'Dockerfile').read_text()
    template = NODE_TEMPLATE.read_text()

    assert re.search(r'^FROM (\S+)$', image, re.M).group(1) == re.search(r'^FROM (\S+)$', template, re.M).group(1)
    user_block = re.compile(r'^ARG VERTAIR_UID\nARG VERTAIR_GID\nRUN [^\n]*\n(?: [^\n]*\n)*', re.M)
    strip_messages = re.compile(r'\(the [^)]*\) ')
    assert strip_messages.sub('', user_block.search(image).group(0)) == \
        strip_messages.sub('', user_block.search(template).group(0))
    (template_install,) = re.findall(r'^RUN npm install -g (.*)$', template, re.M)
    (image_install,) = re.findall(r'^RUN npm install -g (.*)$', image, re.M)
    # v8.1 PM Agents REQ-02: the subscribers run here, so the image installs
    # what the template installs for its subscriber.
    assert set(image_install.split()) == set(template_install.split())
    assert re.search(r'^USER vertair$', image, re.M)
    # Its own entrypoint, which starts one subscriber per enabled project
    # (tests/test_pm_agents_container.py), not the template's one.
    (entrypoint,) = re.findall(r'^ENTRYPOINT (.*)$', image, re.M)
    assert entrypoint == '["/usr/local/lib/pm-agents/entrypoint"]'


def test_tokens_never_enter_the_image_or_the_repository():
    assert 'credentials' in (PM_AGENTS / '.dockerignore').read_text().split()
    ignore = (PM_AGENTS / 'credentials' / '.gitignore').read_text().splitlines()
    assert '*' in ignore and '!.gitignore' in ignore


def test_the_pm_agents_memory_tokens_are_mounted_by_the_pm_agents_container_only():
    """Know 2 build audit F1: a project container mounts the project agents'
    tokens and no path of services/pm-agents, and the PM Agents container
    mounts its own agents' tokens and not the project agents'."""
    assert _mounts(_services()['pm-agents']).count(
        '../pm-agents/memory-credentials:/run/pm-agents-source/memory:ro') == 1
    assert 'memory/credentials:' not in CORE_COMPOSE.read_text()
    holders = [str(p.relative_to(SOURCE_ROOT)) for p in _compose_like_files()
               if 'node_modules' not in p.parts and re.search(r'^ *- \S*pm-agents/memory-credentials', p.read_text(), re.M)]
    assert holders == ['services/core/docker-compose.yml']
    for generator in (SOURCE_ROOT / 'scripts' / 'init-project.sh',
                      SOURCE_ROOT / 'Docker Templates' / 'docker-compose.template'):
        mounts = re.findall(r'^ *- (\S*(?:services/|pm-agents)\S*:/\S*)$', generator.read_text(), re.M)
        assert mounts == ['../../services/memory/credentials:/run/secrets/memory:ro'], generator.name


def test_memory_tokens_never_enter_memorys_image_or_the_repository():
    """Agent Memory Query REQ-04: Memory's image copies its whole build
    context, so the credentials directory is excluded from it; and git
    ignores every file in the directory but its .gitignore, which makes the
    directory exist in every checkout."""
    memory = SOURCE_ROOT / 'services' / 'memory'
    assert re.search(r'^COPY \. ', (memory / 'Dockerfile').read_text(), re.M)
    excluded = (memory / '.dockerignore').read_text().splitlines()
    assert 'credentials' in excluded
    assert not [line for line in excluded if line.startswith('!')]
    assert 'memory-credentials' in (PM_AGENTS / '.dockerignore').read_text().splitlines()
    for directory in (memory / 'credentials', PM_AGENTS / 'memory-credentials'):
        rules = [line for line in (directory / '.gitignore').read_text().splitlines()
                 if line and not line.startswith('#')]
        assert rules == ['*', '!.gitignore']


def test_only_the_runtime_install_line_names_a_vendor():
    """I-11: the one exception is the agent-runtime install line the image
    takes from the template."""
    owned = [PM_AGENTS / 'Dockerfile', CORE_COMPOSE, *sorted((SOURCE_ROOT / 'services' / 'core' / 'artifacts').rglob('*.py'))]
    hits = [f'{p.name}:{n}' for p in owned for n, line in enumerate(p.read_text().splitlines(), 1)
            if re.search(r'claude|anthropic', line, re.I) and not line.startswith('RUN npm install -g ')]
    assert hits == []
