"""
One Core image that does not depend on the checkout.

- File permissions. COPY keeps the modes the checkout has, and `librarian`
  runs as the projects' user, not root, so a checkout made under `umask 077`
  gave it code it could not read and it restarted in a loop. Both stages the
  final image copies from make their files readable by every user before
  that copy.
- One image. The six Core services with `build: .` all name the same
  `image:`, so the startup step builds it once; none names it without a
  build, so Compose never tries to pull that name on a first start.
- DNS (BF-046). Every service has `dns_search: .`, so a lookup of a service
  name is not asked again with the host's search domain appended.

Needs no service, no database, no Docker and no .env file: the Dockerfile and
the compose file are read as text.
"""

from __future__ import annotations

import re
from pathlib import Path

SOURCE_ROOT = Path(__file__).resolve().parents[3]
CORE_DIR = SOURCE_ROOT / 'services' / 'core'
DOCKERFILE = CORE_DIR / 'Dockerfile'
CORE_COMPOSE = CORE_DIR / 'docker-compose.yml'
SHARED_IMAGE = 'vertair-core'


def _code_lines(text: str) -> list[str]:
    return [line for line in text.splitlines() if line.strip() and not line.lstrip().startswith('#')]


def _instructions() -> list[str]:
    """The Dockerfile's instructions, one string each, continuation lines joined."""
    out: list[str] = []
    pending = ''
    for line in _code_lines(DOCKERFILE.read_text()):
        pending += line.strip()
        if pending.endswith('\\'):
            pending = pending[:-1].rstrip() + ' '
            continue
        out.append(pending)
        pending = ''
    assert not pending, 'the Dockerfile ends on a continuation line'
    return out


def _stages() -> list[tuple[str | None, list[str]]]:
    """(stage name, instructions after its FROM) for each stage, in order."""
    stages: list[tuple[str | None, list[str]]] = []
    for instruction in _instructions():
        match = re.match(r'FROM\s+\S+(?:\s+AS\s+(\S+))?$', instruction, flags=re.I)
        if match:
            stages.append((match.group(1), []))
        else:
            assert stages, f'an instruction before the first FROM: {instruction}'
            stages[-1][1].append(instruction)
    return stages


def _services() -> dict[str, str]:
    text = CORE_COMPOSE.read_text()
    body = text[text.index('\nservices:\n') + len('\nservices:\n'):text.index('\nnetworks:\n')]
    blocks = re.split(r'^  ([a-z][a-z0-9-]*):\n', body, flags=re.M)
    return dict(zip(blocks[1::2], blocks[2::2]))


def _key(block: str, key: str) -> str | None:
    """A service's own top-level key (four spaces in), as written, or None."""
    for line in _code_lines(block):
        match = re.match(rf'^    {re.escape(key)}:(.*)$', line)
        if match:
            return match.group(1).strip()
    return None


def test_both_copied_stages_make_their_files_readable_before_the_final_copy():
    stages = _stages()
    named = {name: body for name, body in stages if name}
    final_name, final = stages[-1]
    assert final_name is None, 'the final stage is the unnamed one that runs'

    ui_build = [n for n, i in enumerate(named['ui']) if i.startswith('RUN ') and 'npm run build' in i]
    assert ui_build, 'stage ui builds the UI'
    ui_chmod = [
        n for n, i in enumerate(named['ui'])
        if i.startswith('RUN ') and re.search(r'chmod -R a\+rX /build/library/static/library/ui(\s|$)', i)
    ]
    assert ui_chmod, 'stage ui makes its build output readable by every user'
    assert ui_chmod[-1] >= ui_build[-1], 'the chmod comes with or after the build that writes the files'
    assert ui_chmod[-1] == len(named['ui']) - 1, 'nothing after the chmod writes the output again'

    source_chmod = [
        n for n, i in enumerate(named['source'])
        if i.startswith('RUN ') and re.search(r'chmod -R a\+rX /source(\s|$)', i)
    ]
    assert source_chmod, 'stage source makes the checkout readable by every user'
    copy = max(n for n, i in enumerate(named['source']) if i.startswith('COPY '))
    assert source_chmod[-1] > copy, 'the chmod comes after the checkout is copied in'
    assert source_chmod[-1] == len(named['source']) - 1, 'nothing after the chmod adds a file with the checkout\'s modes'

    copies = [i for i in final if i.startswith('COPY --from=')]
    assert any(i.startswith('COPY --from=source ') for i in copies), copies
    assert any(i.startswith('COPY --from=ui ') for i in copies), copies


def test_the_dockerfile_header_names_the_services_compose_runs_it_as():
    header = DOCKERFILE.read_text().split('\nFROM ', 1)[0]
    assert 'three roles' not in header
    for name, block in _services().items():
        if _key(block, 'build') == '.':
            assert f'`{name}`' in header, f'the header does not name {name}'


def test_every_service_built_here_names_one_shared_image():
    built = {name: block for name, block in _services().items() if _key(block, 'build') == '.'}
    assert sorted(built) == sorted(['migrate', 'api', 'relay', 'consumers', 'librarian', 'library-reconcile'])
    images = {name: _key(block, 'image') for name, block in built.items()}
    assert set(images.values()) == {SHARED_IMAGE}, images


def test_no_service_names_the_shared_image_without_building_it():
    for name, block in _services().items():
        if _key(block, 'image') == SHARED_IMAGE:
            assert _key(block, 'build') == '.', f'{name} names {SHARED_IMAGE} without `build: .`, so Compose would pull it'


def test_every_service_has_dns_search_dot():
    services = _services()
    assert len(services) == 8, sorted(services)
    for name, block in services.items():
        assert _key(block, 'dns_search') == '.', f'{name} has no `dns_search: .`'


if __name__ == '__main__':
    for _name, _fn in list(globals().items()):
        if _name.startswith('test_') and callable(_fn):
            _fn()
            print(f'ok {_name}')
