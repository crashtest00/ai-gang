"""
Manifest-backed agent/project registry — a Python reimplementation of the
parts of services/scrummaster/src/registry.js this service needs for
assignment validation, reused here since assignment must be validated
against the same roster the platform already requires.

The roster is the set of installed modules under ``VERTAIR_MODULES_PATH``
(default ``/agent-docs/modules``; ``setup/modules`` in a checkout): one
level of subdirectories, each a local package whose ``package.json`` is its
manifest (Agent Discovery REQ-01, REQ-02). Each manifest's ``vertair.agents``
entries become index entries carrying the fields the retired catalog held
(``displayName``, ``routing``, ``agentCard``, ``assignableByRefinement``)
plus the module's packageId. Nothing is read from ``node_modules`` or a
registry.

Architectural decision: a Python/Django service cannot require()
services/scrummaster/src/registry.js, so the manifest-loading and
validation rules are reimplemented here, reading the SAME on-disk manifests
ScrumMaster's registry reads (the same ``VERTAIR_MODULES_PATH`` variable and
``PROJECTS_CONFIG_PATH``). Reading files avoids adding a synchronous runtime
dependency to every write this service accepts. The tradeoff: two
independent implementations of the SAME validation rules must be kept in sync
by hand if either one changes.

Core cannot load a definition's TypeScript, and does not need to: routing
and the agent card are held in the manifest's JSON (Agent Discovery, Design
1). It checks that a standard agent's ``definition`` file exists and that a
non-standard agent (``exception``) carries the fields Agent Definitions
REQ-12 names.

An agent a project's ``agents`` list names that no installed module offers is
**absent** (Agent Discovery REQ-05): the project still loads, its list keeps
the name, one line per absent agent per project is logged at load, and every
reader that walks the list uses ``get_installed_project_agents``.
"""

from __future__ import annotations

import json
import logging
import os
import threading
from typing import Any, Optional

from django.conf import settings

logger = logging.getLogger(__name__)

SPEC_VERSION = '0.2.0'
DEFAULT_MODULES_PATH = '/agent-docs/modules'

_lock = threading.Lock()
_catalog: Optional[dict[str, Any]] = None   # {'by_id': {...}, 'ids': [...]}
_projects: Optional[dict[str, Any]] = None  # {name: {'name', 'jiraProjectKey', 'agents': [...]}}


def _modules_path() -> str:
    return getattr(settings, 'VERTAIR_MODULES_PATH', None) or os.environ.get('VERTAIR_MODULES_PATH', DEFAULT_MODULES_PATH)


def _projects_path() -> str:
    return getattr(settings, 'PROJECTS_CONFIG_PATH', None) or os.environ.get('PROJECTS_CONFIG_PATH', '/app/config/projects.json')


def _read_json(path: str) -> Any:
    with open(path, encoding='utf-8') as fh:
        return json.load(fh)


def _is_text(value: Any) -> bool:
    return isinstance(value, str) and bool(value.strip())


def _is_text_list(value: Any) -> bool:
    return isinstance(value, list) and all(_is_text(item) for item in value)


def _module_dirs(path: str) -> list[str]:
    """The immediate subdirectories of the modules path, sorted. Discovery
    reads this one level only (Agent Discovery REQ-02)."""
    return sorted(name for name in os.listdir(path) if os.path.isdir(os.path.join(path, name)))


def _validate_agent_entry(module_dir: str, module_root: str, agent_id: str, entry: Any, errors: list[str]) -> None:
    where = f'module "{module_dir}": agent "{agent_id}"'
    if not isinstance(entry, dict):
        errors.append(f'{where} must be an object')
        return
    if not _is_text(entry.get('displayName')):
        errors.append(f'{where}: displayName is required')
    routing = entry.get('routing')
    if not isinstance(routing, dict) or not _is_text(routing.get('channelSuffix')):
        errors.append(f'{where}: routing.channelSuffix is required')
    card = entry.get('agentCard')
    if not isinstance(card, dict) or not _is_text(card.get('name')) or not _is_text(card.get('description')):
        errors.append(f'{where}: agentCard.{{name,description}} are required')
    if 'assignableByRefinement' in entry and not isinstance(entry['assignableByRefinement'], bool):
        errors.append(f'{where}: assignableByRefinement must be true or false when present')

    has_exception = 'exception' in entry
    has_definition = 'definition' in entry
    if has_exception and (has_definition or 'profile' in entry):
        errors.append(f'{where}: an entry that holds exception must not also hold definition or profile')
    elif not has_exception and not has_definition:
        errors.append(f'{where}: an entry must hold exception or definition')

    if has_exception:
        # Agent Definitions REQ-12: the test it meets and why, one instruction
        # file, a model and tools; skills are optional.
        if not _is_text(entry.get('exception')):
            errors.append(f'{where}: exception must name the test the agent meets and why')
        if not _is_text(entry.get('instructions')):
            errors.append(f'{where}: instructions is required for a non-standard agent')
        if not _is_text(entry.get('model')):
            errors.append(f'{where}: model is required for a non-standard agent')
        if not _is_text_list(entry.get('tools')):
            errors.append(f'{where}: tools must be a list of tool names for a non-standard agent')
        if 'skills' in entry and not _is_text_list(entry['skills']):
            errors.append(f'{where}: skills must be a list of skill names when present')
    elif has_definition:
        definition = entry.get('definition')
        if not _is_text(definition):
            errors.append(f'{where}: definition must be a module-relative path')
        elif not os.path.isfile(os.path.join(module_root, definition)):
            errors.append(f'{where}: definition "{definition}" is not a file in the module')
        if 'profile' in entry and not _is_text(entry['profile']):
            errors.append(f'{where}: profile must be a profile name when present')


def _parse_manifest(module_dir: str, module_root: str, raw: Any, errors: list[str]) -> dict[str, dict[str, Any]]:
    """Validate one manifest, appending every problem found to ``errors``,
    and return its agents as index entries (empty when the manifest is too
    malformed to read any)."""
    where = f'module "{module_dir}"'
    if not isinstance(raw, dict):
        errors.append(f'{where}: package.json must be a JSON object')
        return {}
    package_id = raw.get('name')
    if not _is_text(package_id):
        errors.append(f'{where}: name (the packageId) is required')
    if not _is_text(raw.get('version')):
        errors.append(f'{where}: version is required')
    keywords = raw.get('keywords')
    if not isinstance(keywords, list) or 'standardagent' not in keywords:
        errors.append(f'{where}: keywords must include "standardagent"')

    standard = raw.get('standardagent')
    entry_agents = standard.get('entryAgents') if isinstance(standard, dict) else None
    if not _is_text_list(entry_agents) or not entry_agents:
        errors.append(f'{where}: standardagent.entryAgents must be a non-empty list of agent ids')
        entry_agents = []
    if isinstance(standard, dict) and 'parentHooks' in standard:
        errors.append(f'{where}: standardagent.parentHooks must be absent')

    block = raw.get('vertair')
    if not isinstance(block, dict):
        errors.append(f'{where}: the vertair block is required')
        return {}
    if block.get('specVersion') != SPEC_VERSION:
        errors.append(f'{where}: vertair.specVersion must be "{SPEC_VERSION}" (found {json.dumps(block.get("specVersion"))})')
    agents = block.get('agents')
    if not isinstance(agents, dict) or not agents:
        errors.append(f'{where}: vertair.agents must be a non-empty object')
        return {}

    for agent_id in entry_agents:
        if agent_id not in agents:
            errors.append(f'{where}: entry agent "{agent_id}" has no vertair.agents entry')
    for agent_id in agents:
        if agent_id not in entry_agents:
            errors.append(f'{where}: vertair.agents entry "{agent_id}" is not an entry agent')

    parsed: dict[str, dict[str, Any]] = {}
    for agent_id, entry in agents.items():
        _validate_agent_entry(module_dir, module_root, agent_id, entry, errors)
        if isinstance(entry, dict):
            parsed[agent_id] = {'id': agent_id, **entry, 'packageId': package_id}
    return parsed


def _parse_modules(path: str) -> dict[str, Any]:
    """Read and validate every manifest under ``path``. Raises ValueError
    with one message naming every problem and the module it is in
    (Agent Discovery REQ-04). A directory with no package.json is skipped
    with one log line naming it (REQ-02)."""
    errors: list[str] = []
    try:
        module_dirs = _module_dirs(path)
    except OSError as err:
        raise ValueError(f'Invalid agent modules at {path}:\n  - cannot read the modules directory: {err}') from err

    by_id: dict[str, Any] = {}
    owner_of_agent: dict[str, str] = {}
    owner_of_package: dict[str, str] = {}
    for module_dir in module_dirs:
        module_root = os.path.join(path, module_dir)
        manifest_path = os.path.join(module_root, 'package.json')
        if not os.path.isfile(manifest_path):
            logger.warning('[registry] skipping %s: no package.json', module_root)
            continue
        try:
            raw = _read_json(manifest_path)
        except (OSError, ValueError) as err:
            errors.append(f'module "{module_dir}": cannot read package.json: {err}')
            continue
        entries = _parse_manifest(module_dir, module_root, raw, errors)
        package_id = raw.get('name') if isinstance(raw, dict) else None
        if _is_text(package_id):
            if package_id in owner_of_package:
                errors.append(f'module "{module_dir}": packageId "{package_id}" is already used by module '
                              f'"{owner_of_package[package_id]}"')
            else:
                owner_of_package[package_id] = module_dir
        for agent_id, entry in entries.items():
            if agent_id in owner_of_agent:
                errors.append(f'module "{module_dir}": agent id "{agent_id}" is already offered by module '
                              f'"{owner_of_agent[agent_id]}"')
            else:
                owner_of_agent[agent_id] = module_dir
                by_id[agent_id] = entry

    if errors:
        joined = '\n  - '.join(errors)
        raise ValueError(f'Invalid agent modules at {path}:\n  - {joined}')
    return {'by_id': by_id, 'ids': list(by_id.keys())}


def _parse_projects(raw: dict, path: str, catalog: dict[str, Any]) -> dict[str, Any]:
    errors = []
    projects_list = raw.get('projects')
    if not isinstance(projects_list, list):
        errors.append('"projects" must be a non-empty array')
        projects_list = []

    by_name = {}
    for i, entry in enumerate(projects_list):
        where = f'projects[{i}]'
        name = entry.get('name') if isinstance(entry, dict) else None
        if not name or not isinstance(name, str):
            errors.append(f'{where}.name is required')
            continue
        if name in by_name:
            errors.append(f'duplicate project name "{name}" ({where})')
        agent_ids = entry.get('agents')
        if not isinstance(agent_ids, list):
            errors.append(f'{where}.agents must be an array (project: {name})')
            agent_ids = []
        else:
            # Agent Discovery REQ-05: an agent no installed module offers is
            # absent, not an error. The name stays in the project's list.
            for aid in agent_ids:
                if aid not in catalog['by_id']:
                    logger.warning('[registry] agent "%s" is absent from project "%s": no installed module offers it',
                                   aid, name)
        by_name[name] = {'name': name, 'jiraProjectKey': entry.get('jiraProjectKey'), 'agents': agent_ids}

    if errors:
        joined = '\n  - '.join(errors)
        raise ValueError(f'Invalid project configuration at {path}:\n  - {joined}')

    return by_name


def load(force: bool = False) -> None:
    global _catalog, _projects
    with _lock:
        if _catalog is not None and _projects is not None and not force:
            return
        m_path = _modules_path()
        p_path = _projects_path()
        _catalog = _parse_modules(m_path)
        _projects = _parse_projects(_read_json(p_path), p_path, _catalog)


def module_agent_ids() -> set[str]:
    """The agent ids the installed manifests offer, as the files stand now.

    Read at every use and never cached, unlike ``load``: a caller that must
    see a module removed while the process runs (a library credential's next
    call, ``artifacts/credentials.py``) uses this. It is lenient where
    ``load`` is strict: a module whose manifest cannot be read offers
    nothing, and an unreadable directory raises OSError."""
    ids: set[str] = set()
    path = _modules_path()
    for module_dir in _module_dirs(path):
        try:
            raw = _read_json(os.path.join(path, module_dir, 'package.json'))
        except (OSError, ValueError):
            continue
        block = raw.get('vertair') if isinstance(raw, dict) else None
        agents = block.get('agents') if isinstance(block, dict) else None
        if isinstance(agents, dict):
            ids.update(agent_id for agent_id in agents if _is_text(agent_id))
    return ids


def get_agent(agent_id: str) -> Optional[dict[str, Any]]:
    load()
    return _catalog['by_id'].get(agent_id)


def get_project(name: str) -> Optional[dict[str, Any]]:
    load()
    return _projects.get(name)


def get_installed_project_agents(name: str) -> list[str]:
    """The ids in a project's ``agents`` list that an installed module offers,
    in list order: the list less every absent agent (Agent Discovery REQ-05,
    REQ-06). Empty for a project with no configuration."""
    load()
    project = _projects.get(name)
    if not project:
        return []
    return [agent_id for agent_id in project['agents'] if agent_id in _catalog['by_id']]


def get_project_names() -> list[str]:
    load()
    return list(_projects.keys())


def get_all_agent_ids() -> list[str]:
    load()
    return list(_catalog['ids'])


def normalize_project_name(name: str) -> str:
    return str(name).strip().lower()


# Stream topology names ScrumMaster's own gateway/webhook flows use —
# reused verbatim so webhook_consumer.py can read
# the SAME webhookStreamName ScrumMaster's server.js already publishes to
# (see that module's comment for why: a second, independent consumer group
# on ScrumMaster's existing stream, not a new stream).
WEBHOOK_GROUP = 'scrummaster'


def webhook_stream_name(project_name: str) -> str:
    return f'vertair:webhooks:{normalize_project_name(project_name)}'


def gateway_stream_name(project_name: str) -> str:
    """ScrumMaster's own gateway stream, named verbatim as
    `services/scrummaster/src/registry.js`'s `gatewayStreamName` names it —
    the same reuse-not-reinvent rule `webhook_stream_name` above follows.

    `core` publishes onto it for one reason: REQ-01's `recordPipelineFailure`
    publishes the retry for ScrumMaster with the canonical `workItemId`
    Jenkins has no way to know (canonical-delivery-state.md REQ-01)."""
    return f'vertair:gateway:{normalize_project_name(project_name)}'


def agent_stream_name(project_name: str, suffix: str) -> str:
    """An agent channel stream, ScrumMaster -> agent, named verbatim as
    `services/scrummaster/src/registry.js`'s `agentStreamName` names it
    (`vertair:agent:{project}:{suffix}`), by the same reuse-not-reinvent rule
    as the two names above.

    `core` never publishes onto it and never consumes it as ScrumMaster's
    agents do: its only reader here is the A2A archive group
    (`a2a_archive.py`, durable-a2a-message-record.md §4), which stores each
    dispatch as it appeared."""
    return f'vertair:agent:{normalize_project_name(project_name)}:{suffix}'
