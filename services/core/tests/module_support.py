"""
Module fixtures for the registry's tests (Agent Discovery REQ-01, REQ-02).

A module is a directory with a `package.json` manifest. `write_module` writes
one under a modules root; `core_module_copy` copies the real core module
(setup/modules/core), so a case that needs the real roster plus a test module
builds a root holding both.
"""

from __future__ import annotations

import json
import shutil
from pathlib import Path
from typing import Any, Optional

SOURCE_ROOT = Path(__file__).resolve().parents[3]
CORE_MODULE = SOURCE_ROOT / 'setup' / 'modules' / 'core'

# A standard entry names a TypeScript definition the registry checks exists but
# never loads (Core is Python): this one is enough for that check.
DEFINITION_FILE = 'definitions.ts'


def agent_entry(agent_id: str, suffix: str, **extra: Any) -> dict[str, Any]:
    """One `vertair.agents` entry in the standard's form, with the fields the
    retired catalog held (displayName, routing, agentCard)."""
    entry: dict[str, Any] = {
        'displayName': agent_id,
        'routing': {'channelSuffix': suffix},
        'agentCard': {'name': agent_id, 'description': 'stand-in'},
        'definition': DEFINITION_FILE,
    }
    entry.update(extra)
    return entry


def write_module(root: Path, directory: str, agents: dict[str, dict[str, Any]], *, package_id: Optional[str] = None,
                 manifest: Optional[dict[str, Any]] = None) -> Path:
    """Write `<root>/<directory>/package.json` offering `agents` (id to
    entry), plus an empty definition file. `manifest` replaces the whole
    manifest, for a case that needs a malformed one."""
    module = Path(root) / directory
    module.mkdir(parents=True, exist_ok=True)
    (module / DEFINITION_FILE).write_text('export const agents = {};\n')
    body = manifest if manifest is not None else {
        'name': package_id or f'test-{directory}',
        'version': '1.0.0',
        'keywords': ['standardagent'],
        'standardagent': {'entryAgents': list(agents)},
        'vertair': {'specVersion': '0.2.0', 'agents': agents},
    }
    (module / 'package.json').write_text(json.dumps(body))
    return module


def core_module_copy(root: Path) -> Path:
    """Copy the real core module (manifest, definitions, instructions, skills)
    into `<root>/core`."""
    target = Path(root) / 'core'
    shutil.copytree(CORE_MODULE, target, ignore=shutil.ignore_patterns('test', 'node_modules'))
    return target
