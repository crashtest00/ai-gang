"""
Agent Discovery (v10.0), Core's side: REQ-02 through REQ-06.

Core's registry builds its agent index from the module manifests under
`VERTAIR_MODULES_PATH` (`workitems/registry.py`), validates them naming the
module, loads a project that names an absent agent, and leaves absent agents
out of every list a person or agent is shown. Each case drives the real
registry, the real assignment validator and the real archive-target
enumeration; nothing here replaces the function a requirement names.

The running-install halves (REQ-02's `ls` in a service, the restart steps of
REQ-03 and REQ-05, REQ-07's dispatch) are deferred to v10.2 (build brief,
Finding 2).
"""

from __future__ import annotations

import json
import logging
from pathlib import Path

import pytest

from workitems import a2a_archive, assignment, materialize, registry
from workitems.assignment import AGENT_NOT_AVAILABLE, UNKNOWN_AGENT

from tests.module_support import CORE_MODULE, agent_entry, core_module_copy, write_module

SOURCE_ROOT = Path(__file__).resolve().parents[3]
ROSTER_AT_BASE = CORE_MODULE / 'test' / 'fixtures' / 'roster-058ea63.json'

TEST_AGENT = 'test-agent'
PROJECT = 'acme'
BARE = 'bare'


@pytest.fixture(autouse=True)
def _reload_registry_after():
    """`settings` restores the paths a case pointed elsewhere on teardown;
    the registry is reloaded from the restored ones."""
    yield
    registry.load(force=True)


def _projects(tmp_path: Path, *projects: dict) -> str:
    path = tmp_path / 'projects.json'
    path.write_text(json.dumps({'projects': list(projects)}))
    return str(path)


def _indexed_ids() -> list[str]:
    """The ids the registry's index holds, in index order: the structure
    `get_agent` and `get_installed_project_agents` read."""
    registry.load()
    return list(registry._catalog['by_id'])


def _point_at(settings, modules: Path, projects: str) -> None:
    settings.VERTAIR_MODULES_PATH = str(modules)
    settings.PROJECTS_CONFIG_PATH = projects
    registry.load(force=True)


@pytest.fixture
def with_test_module(settings, tmp_path):
    """The core module and a test module offering `test-agent`, with `acme`
    enabling the test agent and `bare` not."""
    modules = tmp_path / 'modules'
    core_module_copy(modules)
    write_module(modules, 'extra', {TEST_AGENT: agent_entry(TEST_AGENT, 'test')})
    projects = _projects(
        tmp_path,
        {'name': PROJECT, 'jiraProjectKey': 'AC', 'agents': ['refinement-agent', 'backend-agent', TEST_AGENT]},
        {'name': BARE, 'jiraProjectKey': 'BA', 'agents': ['refinement-agent', 'backend-agent']})
    _point_at(settings, modules, projects)
    return modules


@pytest.fixture
def with_test_module_removed(settings, tmp_path):
    """The same projects after the test module is removed: `acme` still names
    `test-agent`, which no installed module offers."""
    modules = tmp_path / 'modules'
    core_module_copy(modules)
    projects = _projects(
        tmp_path,
        {'name': PROJECT, 'jiraProjectKey': 'AC', 'agents': ['refinement-agent', 'backend-agent', TEST_AGENT]},
        {'name': BARE, 'jiraProjectKey': 'BA', 'agents': ['refinement-agent', 'backend-agent']})
    _point_at(settings, modules, projects)
    return modules


# ----------------------------------------------------- REQ-03: the index

def test_the_index_of_the_core_module_equals_the_roster_at_the_base_less_desktop(settings, tmp_path):
    """Agent Discovery REQ-03: with the core module the only module, the
    registry's index holds the ids, display names, channel suffixes and agent
    cards ScrumMaster's deleted catalog held at the base commit, less the
    retired Desktop Agent."""
    base = json.loads(ROSTER_AT_BASE.read_text())['agents']
    # The fixture already leaves the retired agent out: no entry owns its stream.
    assert 'desktop' not in [entry['routing']['channelSuffix'] for entry in base]
    modules = tmp_path / 'modules'
    core_module_copy(modules)
    _point_at(settings, modules, _projects(tmp_path, {'name': PROJECT, 'agents': []}))

    assert _indexed_ids() == [entry['id'] for entry in base]
    for entry in base:
        indexed = registry.get_agent(entry['id'])
        assert indexed['displayName'] == entry['displayName']
        assert indexed['routing'] == entry['routing']
        assert indexed['agentCard'] == entry['agentCard']
        assert indexed.get('assignableByRefinement') == entry.get('assignableByRefinement')
        assert indexed['packageId'] == 'vertair-core-agents'
    # Nor does the index: no installed agent owns the retired agent's stream.
    assert 'desktop' not in [registry.get_agent(a)['routing']['channelSuffix'] for a in _indexed_ids()]


def test_the_installed_modules_index_the_core_agents_and_the_two_v10_2_agents(settings, tmp_path):
    """v10.2: with the modules directory the install ships, the registry's
    index holds the core module's agents and each new module's entry agent,
    with the display name and channel suffix its manifest names, and with
    `assignableByRefinement` false, as Quality Engineer REQ-01 and Archivist
    REQ-01 require."""
    base = json.loads(ROSTER_AT_BASE.read_text())['agents']
    shipped = SOURCE_ROOT / 'setup' / 'modules'
    _point_at(settings, shipped, _projects(tmp_path, {'name': PROJECT, 'agents': []}))

    expected = {
        'quality-engineer-agent': ('Quality Engineer Agent', 'quality', 'quality-engineer'),
        'archivist-agent': ('Archivist Agent', 'archivist', 'archivist'),
    }
    assert sorted(_indexed_ids()) == sorted([entry['id'] for entry in base] + list(expected))
    for agent_id, (display_name, suffix, directory) in expected.items():
        indexed = registry.get_agent(agent_id)
        assert indexed['displayName'] == display_name
        assert indexed['routing']['channelSuffix'] == suffix
        assert indexed['assignableByRefinement'] is False
        manifest = json.loads((shipped / directory / 'package.json').read_text())
        assert indexed['packageId'] == manifest['name']
    # No other module's package id is the core module's.
    assert [registry.get_agent(entry['id'])['packageId'] for entry in base] == ['vertair-core-agents'] * len(base)


def test_a_test_module_adds_its_agent_beside_the_core_module_without_editing_core(with_test_module):
    indexed = registry.get_agent(TEST_AGENT)
    assert indexed['id'] == TEST_AGENT and indexed['packageId'] == 'test-extra'
    assert registry.get_agent('backend-agent')['packageId'] == 'vertair-core-agents'
    assert TEST_AGENT in _indexed_ids()
    assert registry.get_project(PROJECT)['agents'][-1] == TEST_AGENT
    # An enabled and installed agent passes the real assignment validator.
    assert assignment.validate_assignment(PROJECT, TEST_AGENT)['ok'] is True
    assert assignment.validate_assignment(BARE, TEST_AGENT)['code'] == AGENT_NOT_AVAILABLE


# ------------------------------------------------- REQ-02: where modules live

def test_with_another_modules_path_the_registry_indexes_that_directorys_modules_only(settings, tmp_path):
    other = tmp_path / 'other'
    write_module(other, 'solo', {'solo-agent': agent_entry('solo-agent', 'solo')})
    _point_at(settings, other, _projects(tmp_path, {'name': PROJECT, 'agents': ['solo-agent']}))

    assert _indexed_ids() == ['solo-agent']
    assert registry.get_agent('backend-agent') is None


def test_a_directory_with_no_package_json_is_skipped_with_one_log_line_naming_it(settings, tmp_path, caplog):
    modules = tmp_path / 'modules'
    write_module(modules, 'real', {'solo-agent': agent_entry('solo-agent', 'solo')})
    (modules / 'not-a-module').mkdir()
    (modules / 'not-a-module' / 'README.md').write_text('no manifest here\n')
    with caplog.at_level(logging.WARNING, logger='workitems.registry'):
        _point_at(settings, modules, _projects(tmp_path, {'name': PROJECT, 'agents': ['solo-agent']}))

    skipped = [r.getMessage() for r in caplog.records if 'not-a-module' in r.getMessage()]
    assert len(skipped) == 1 and 'no package.json' in skipped[0]
    assert _indexed_ids() == ['solo-agent']


def test_discovery_reads_one_level_and_nothing_from_node_modules(settings, tmp_path):
    modules = tmp_path / 'modules'
    write_module(modules, 'real', {'solo-agent': agent_entry('solo-agent', 'solo')})
    write_module(modules / 'real' / 'node_modules', 'nested', {'nested-agent': agent_entry('nested-agent', 'nested')})
    write_module(modules / 'deeper' / 'inner', 'leaf', {'leaf-agent': agent_entry('leaf-agent', 'leaf')})
    _point_at(settings, modules, _projects(tmp_path, {'name': PROJECT, 'agents': ['solo-agent']}))

    assert _indexed_ids() == ['solo-agent']


# ------------------------------------------------ REQ-04: invalid manifests

def _load_modules(settings, tmp_path, modules: Path) -> None:
    settings.VERTAIR_MODULES_PATH = str(modules)
    settings.PROJECTS_CONFIG_PATH = _projects(tmp_path, {'name': PROJECT, 'agents': []})
    registry.load(force=True)


def _good_manifest(**changes):
    entry = agent_entry('solo-agent', 'solo')
    manifest = {'name': 'solo-pkg', 'version': '1.0.0', 'keywords': ['standardagent'],
                'standardagent': {'entryAgents': ['solo-agent']},
                'vertair': {'specVersion': '0.2.0', 'agents': {'solo-agent': entry}}}
    manifest.update(changes)
    return manifest


def _non_standard(**changes):
    entry = agent_entry('solo-agent', 'solo', exception='Work that cannot be clearly defined in advance.',
                        instructions='instructions/solo.md', model='standard', tools=['read-file'],
                        skills=['a2a-submit'])
    del entry['definition']
    entry.update(changes)
    return {k: v for k, v in entry.items() if v is not None}


def _manifest_with_entry(entry: dict) -> dict:
    return _good_manifest(**{'vertair': {'specVersion': '0.2.0', 'agents': {'solo-agent': entry}}})


INVALID_MANIFESTS = {
    'a missing name': (_good_manifest(name=None), 'name (the packageId) is required'),
    'a missing version': (_good_manifest(version=None), 'version is required'),
    'keywords without standardagent': (_good_manifest(keywords=['other']), 'keywords must include "standardagent"'),
    'no entryAgents': (_good_manifest(standardagent={'entryAgents': []}), 'standardagent.entryAgents must be a non-empty list'),
    'parentHooks present': (_good_manifest(standardagent={'entryAgents': ['solo-agent'], 'parentHooks': ['x']}),
                            'standardagent.parentHooks must be absent'),
    'a spec version other than 0.2.0': (
        _good_manifest(vertair={'specVersion': '0.1.0', 'agents': {'solo-agent': agent_entry('solo-agent', 'solo')}}),
        'vertair.specVersion must be "0.2.0"'),
    'no vertair block': (_good_manifest(vertair=None), 'the vertair block is required'),
    'an entry agent with no vertair.agents entry': (
        _good_manifest(standardagent={'entryAgents': ['solo-agent', 'ghost-agent']}),
        'entry agent "ghost-agent" has no vertair.agents entry'),
    'an entry with no entry agent': (
        _good_manifest(standardagent={'entryAgents': ['other-agent']}),
        'vertair.agents entry "solo-agent" is not an entry agent'),
    'an entry with no displayName': (_manifest_with_entry({**agent_entry('solo-agent', 'solo'), 'displayName': ''}),
                                     'displayName is required'),
    'an entry with no channelSuffix': (_manifest_with_entry({**agent_entry('solo-agent', 'solo'), 'routing': {}}),
                                       'routing.channelSuffix is required'),
    'an entry with no agent card': (_manifest_with_entry({**agent_entry('solo-agent', 'solo'), 'agentCard': {'name': 'x'}}),
                                    'agentCard.{name,description} are required'),
    'a non-boolean assignableByRefinement': (
        _manifest_with_entry({**agent_entry('solo-agent', 'solo'), 'assignableByRefinement': 'no'}),
        'assignableByRefinement must be true or false'),
    'an entry holding neither exception nor definition': (
        _manifest_with_entry({k: v for k, v in agent_entry('solo-agent', 'solo').items() if k != 'definition'}),
        'an entry must hold exception or definition'),
    'an entry holding exception and definition': (
        _manifest_with_entry({**_non_standard(), 'definition': 'definitions.ts'}),
        'must not also hold definition or profile'),
    'an entry holding exception and profile': (
        _manifest_with_entry({**_non_standard(), 'profile': 'backend'}),
        'must not also hold definition or profile'),
    'a definition that is not a file in the module': (
        _manifest_with_entry({**agent_entry('solo-agent', 'solo'), 'definition': 'missing.ts'}),
        'definition "missing.ts" is not a file in the module'),
    'an exception with no reason': (_manifest_with_entry(_non_standard(exception='')),
                                    'exception must name the test the agent meets and why'),
    'a non-standard agent with no instructions': (_manifest_with_entry(_non_standard(instructions=None)),
                                                  'instructions is required for a non-standard agent'),
    'a non-standard agent with no model': (_manifest_with_entry(_non_standard(model=None)),
                                           'model is required for a non-standard agent'),
    'a non-standard agent with tools of the wrong type': (_manifest_with_entry(_non_standard(tools='read-file')),
                                                          'tools must be a list of tool names'),
    'a non-standard agent with skills of the wrong type': (_manifest_with_entry(_non_standard(skills='a2a-submit')),
                                                           'skills must be a list of skill names'),
}


@pytest.mark.parametrize('label', sorted(INVALID_MANIFESTS))
def test_a_manifest_with_this_problem_fails_the_load_naming_the_module_and_the_problem(settings, tmp_path, label):
    manifest, expected = INVALID_MANIFESTS[label]
    manifest = {k: v for k, v in manifest.items() if v is not None}
    modules = tmp_path / 'modules'
    write_module(modules, 'broken-module', {}, manifest=manifest)

    with pytest.raises(ValueError) as caught:
        _load_modules(settings, tmp_path, modules)

    assert 'module "broken-module"' in str(caught.value)
    assert expected in str(caught.value)


def test_a_non_standard_agent_declared_in_full_loads(settings, tmp_path):
    modules = tmp_path / 'modules'
    write_module(modules, 'exception-module', {}, manifest=_manifest_with_entry(_non_standard()))
    _load_modules(settings, tmp_path, modules)
    indexed = registry.get_agent('solo-agent')
    assert indexed['exception'] and indexed['instructions'] == 'instructions/solo.md'
    assert 'definition' not in indexed and 'profile' not in indexed


def test_an_unreadable_manifest_fails_the_load_naming_the_module(settings, tmp_path):
    modules = tmp_path / 'modules'
    (modules / 'garbled').mkdir(parents=True)
    (modules / 'garbled' / 'package.json').write_text('{not json')
    with pytest.raises(ValueError, match='module "garbled": cannot read package.json'):
        _load_modules(settings, tmp_path, modules)


def test_one_agent_id_in_two_modules_and_one_package_id_in_two_modules_fail_the_load(settings, tmp_path):
    modules = tmp_path / 'modules'
    write_module(modules, 'first', {'dup-agent': agent_entry('dup-agent', 'one')}, package_id='shared-pkg')
    write_module(modules, 'second', {'dup-agent': agent_entry('dup-agent', 'two')}, package_id='shared-pkg')

    with pytest.raises(ValueError) as caught:
        _load_modules(settings, tmp_path, modules)

    message = str(caught.value)
    assert 'module "second": agent id "dup-agent" is already offered by module "first"' in message
    assert 'module "second": packageId "shared-pkg" is already used by module "first"' in message


def test_two_problems_in_two_modules_appear_in_one_message(settings, tmp_path):
    modules = tmp_path / 'modules'
    write_module(modules, 'alpha', {}, manifest=_good_manifest(version=None))
    write_module(modules, 'beta', {}, manifest=_good_manifest(
        name='beta-pkg', vertair={'specVersion': '9.9', 'agents': {'solo-agent': agent_entry('solo-agent', 'solo')}}))

    with pytest.raises(ValueError) as caught:
        _load_modules(settings, tmp_path, modules)

    message = str(caught.value)
    assert 'module "alpha": version is required' in message
    assert 'module "beta": vertair.specVersion must be "0.2.0"' in message


def test_an_unreadable_modules_directory_fails_the_load_naming_it(settings, tmp_path):
    with pytest.raises(ValueError, match='cannot read the modules directory'):
        _load_modules(settings, tmp_path, tmp_path / 'no-such-directory')


# ----------------------------------------- REQ-05: an absent agent is reported

def test_a_project_naming_an_absent_agent_loads_keeps_the_name_and_logs_one_line_per_agent_and_project(
        settings, tmp_path, caplog):
    modules = tmp_path / 'modules'
    core_module_copy(modules)
    projects = _projects(
        tmp_path,
        {'name': PROJECT, 'agents': ['refinement-agent', TEST_AGENT]},
        {'name': 'second', 'agents': [TEST_AGENT, 'backend-agent']},
        {'name': BARE, 'agents': ['backend-agent']})
    with caplog.at_level(logging.WARNING, logger='workitems.registry'):
        _point_at(settings, modules, projects)

    absent = [r.getMessage() for r in caplog.records if 'absent' in r.getMessage()]
    assert len(absent) == 2
    assert any(f'"{TEST_AGENT}"' in m and f'"{PROJECT}"' in m for m in absent)
    assert any(f'"{TEST_AGENT}"' in m and '"second"' in m for m in absent)
    assert registry.get_project(PROJECT)['agents'] == ['refinement-agent', TEST_AGENT]
    assert registry.get_installed_project_agents(PROJECT) == ['refinement-agent']
    assert registry.get_installed_project_agents('no-such-project') == []


def test_core_archive_targets_for_a_project_leave_out_the_absent_agent_without_error(
        with_test_module_removed):
    targets = a2a_archive.archive_targets()
    streams = {t['stream'] for t in targets if t['project'] == PROJECT}
    assert streams == {
        registry.gateway_stream_name(PROJECT),
        registry.agent_stream_name(PROJECT, 'refinement'),
        registry.agent_stream_name(PROJECT, 'backend'),
    }
    assert registry.agent_stream_name(PROJECT, 'test') not in {t['stream'] for t in targets}


def test_archive_targets_include_an_installed_test_agents_stream(with_test_module):
    assert registry.agent_stream_name(PROJECT, 'test') in {t['stream'] for t in a2a_archive.archive_targets()}


# ------------------------------------------ REQ-06: assignment to an absent agent

def test_an_assignment_to_an_absent_agent_is_refused_unknown_agent_and_the_list_leaves_it_out(
        with_test_module_removed):
    result = assignment.validate_assignment(PROJECT, TEST_AGENT)
    assert result == {'ok': False, 'code': UNKNOWN_AGENT, 'requestedAgent': TEST_AGENT,
                      'permittedAgents': ['refinement-agent', 'backend-agent']}


def test_an_installed_agent_the_project_does_not_enable_is_refused_not_available_with_the_installed_list(
        with_test_module_removed):
    result = assignment.validate_assignment(BARE, 'frontend-agent')
    assert result['code'] == AGENT_NOT_AVAILABLE
    assert result['permittedAgents'] == ['refinement-agent', 'backend-agent']


def test_a_decomposition_naming_an_absent_agent_is_rejected_and_the_permitted_list_omits_it(
        with_test_module_removed):
    result = assignment.validate_decomposition(PROJECT, [
        {'id': 's1', 'displayName': 'One', 'agent': TEST_AGENT},
        {'id': 's2', 'displayName': 'Two', 'agent': 'backend-agent'},
    ])
    assert result['ok'] is False and result['errorCode'] == 'INVALID_AGENT_ASSIGNMENT'
    assert [(r['subtaskId'], r['code']) for r in result['rejected']] == [('s1', UNKNOWN_AGENT)]
    assert result['permittedAgents'] == ['refinement-agent', 'backend-agent']


def test_the_refinement_agents_batch_rejection_lists_installed_agents_only(with_test_module_removed):
    """`materialize._reject_pm_agents_from_refinement` builds `permittedAgents`
    itself when the validation carried none."""
    subtasks = [{'id': 's1', 'displayName': 'Draft', 'agent': 'pm-drafting-agent'}]
    result = materialize._reject_pm_agents_from_refinement(PROJECT, subtasks, {'ok': True}, 'refinement-agent')
    assert result['errorCode'] == 'INVALID_AGENT_ASSIGNMENT'
    assert result['permittedAgents'] == ['refinement-agent', 'backend-agent']
    assert TEST_AGENT not in result['permittedAgents']


def test_the_same_agent_is_accepted_again_when_its_module_is_restored(settings, tmp_path):
    modules = tmp_path / 'modules'
    core_module_copy(modules)
    projects = _projects(tmp_path, {'name': PROJECT, 'agents': ['refinement-agent', TEST_AGENT]})
    _point_at(settings, modules, projects)
    assert assignment.validate_assignment(PROJECT, TEST_AGENT)['code'] == UNKNOWN_AGENT

    write_module(modules, 'extra', {TEST_AGENT: agent_entry(TEST_AGENT, 'test')})
    registry.load(force=True)
    assert assignment.validate_assignment(PROJECT, TEST_AGENT)['ok'] is True
