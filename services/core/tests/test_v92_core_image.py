"""
v9.2 UI Core Views REQ-08: "Core's running image gains the built files and no
Node runtime." Read from the Dockerfile that defines the image: only the ``ui``
stage is based on a Node image, the ``source`` stage drops the UI's source, and
the running (last) stage takes the application from ``source`` and, from
``ui``, only the built ``library/static/library/ui/`` folder.
"""

from __future__ import annotations

import re
import shlex
from dataclasses import dataclass, field
from pathlib import Path

CORE = Path(__file__).resolve().parents[1]
BUILT = 'library/static/library/ui/'


@dataclass
class Stage:
    image: str
    name: str | None
    instructions: list[tuple[str, list[str]]] = field(default_factory=list)


def _instructions(text: str) -> list[tuple[str, list[str]]]:
    """The Dockerfile's instructions in order, as (keyword, words), with line continuations joined."""
    joined = re.sub(r'\\\n', ' ', text)
    out = []
    for line in joined.splitlines():
        line = line.strip()
        if line == '' or line.startswith('#'):
            continue
        keyword, _, rest = line.partition(' ')
        keyword = keyword.upper()
        # Only these lines are tokenised: a shell line such as `RUN echo it's ok` need not be balanced.
        words = shlex.split(rest, posix=True) if keyword in ('FROM', 'COPY', 'ADD') else rest.split()
        out.append((keyword, words))
    return out


def _stages(text: str) -> list[Stage]:
    stages: list[Stage] = []
    for keyword, words in _instructions(text):
        if keyword == 'FROM':
            words = [w for w in words if not w.startswith('--')]
            name = words[2] if len(words) == 3 and words[1].upper() == 'AS' else None
            stages.append(Stage(image=words[0], name=name))
        elif stages:
            stages[-1].instructions.append((keyword, words))
        else:
            # Only an ARG (often a pinned base image) may come before the first FROM.
            assert keyword == 'ARG', f'{keyword} before the first FROM'
    return stages


def _copies(stage: Stage) -> list[tuple[str | None, list[str], str]]:
    """Each COPY or ADD in the stage as (its --from stage or None for the build context, sources, destination)."""
    out = []
    for keyword, words in stage.instructions:
        if keyword not in ('COPY', 'ADD'):
            continue
        flags = [w for w in words if w.startswith('--')]
        paths = [w for w in words if not w.startswith('--')]
        froms = [f.split('=', 1)[1] for f in flags if f.startswith('--from=')]
        out.append((froms[0] if froms else None, paths[:-1], paths[-1]))
    return out


def _is_node(image: str) -> bool:
    """Whether the image is Node's, with any registry, tag or digest: ``node:22-slim``, ``docker.io/library/node``."""
    return image.split('@', 1)[0].rsplit('/', 1)[-1].split(':', 1)[0] == 'node'


def _bases(stages: list[Stage]) -> list[str]:
    """Each stage's base image, with a `FROM <earlier stage>` resolved to that stage's own base."""
    out: list[str] = []
    for i, stage in enumerate(stages):
        earlier = {s.name.lower(): out[j] for j, s in enumerate(stages[:i]) if s.name}
        out.append(earlier.get(stage.image.lower(), stage.image))
    return out


def _dockerfile(path: Path = CORE / 'Dockerfile') -> list[Stage]:
    return _stages(path.read_text())


def test_only_the_ui_stage_is_based_on_a_node_image(path: Path = CORE / 'Dockerfile'):
    stages = _dockerfile(path)
    bases = _bases(stages)
    assert [s.name for s, base in zip(stages, bases) if _is_node(base)] == ['ui']
    # The running stage is neither a Node image nor built on a stage that is (`FROM ui`).
    assert not _is_node(bases[-1])


def test_the_source_stage_copies_the_context_and_removes_ui(path: Path = CORE / 'Dockerfile'):
    sources = [s for s in _dockerfile(path) if s.name == 'source']
    assert len(sources) == 1, 'the Dockerfile has no single `source` stage'
    (source,) = sources
    assert _copies(source) == [(None, ['.'], '/source/')]
    removals = [
        i for i, (keyword, words) in enumerate(source.instructions)
        if keyword == 'RUN' and words[:2] == ['rm', '-rf'] and '/source/ui' in words[2:]
    ]
    copy_at = next(i for i, (keyword, _) in enumerate(source.instructions) if keyword == 'COPY')
    assert removals and removals[-1] > copy_at
    # Nothing in the stage puts anything back after the removal.
    assert not any(k in ('COPY', 'ADD') for k, _ in source.instructions[removals[-1]:])


def test_the_running_stage_takes_the_application_from_source_and_only_the_built_folder_from_ui(
    path: Path = CORE / 'Dockerfile',
):
    stages = _dockerfile(path)
    running = stages[-1]
    assert running.name not in ('ui', 'source')
    copies = _copies(running)
    assert 'ADD' not in [k for k, _ in running.instructions]
    # From the build context, only the requirements file (installed before the application): never `COPY . .`.
    context = [c for c in copies if c[0] is None]
    assert context == [(None, ['requirements.txt'], './')]
    # The application comes from the source stage, whole.
    assert ('source', ['/source/'], './') in copies
    # From the ui stage, only the built folder, to the same place in the application.
    from_ui = [c for c in copies if c[0] == 'ui']
    assert len(from_ui) == 1
    _, sources, dest = from_ui[0]
    assert len(sources) == 1 and sources[0].endswith('/' + BUILT)
    assert dest == './' + BUILT
    # No other stage feeds the running one.
    assert {c[0] for c in copies} == {None, 'source', 'ui'}
