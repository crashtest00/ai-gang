"""memory-proposer's place in Memory's compose file (Assertions REQ-13; build
brief I-47, I-48): only on an internal network that memory-semantics alone
also joins, no port, no credential; and memory-semantics' addresses for it
match the ports the reporter and runtime listen on. The live check, a
client inside the proposer's network namespace, is the orchestrator's."""

from pathlib import Path

import yaml

from proposer import reporter

COMPOSE = yaml.safe_load((Path(__file__).resolve().parent.parent / 'docker-compose.yml').read_text())
SERVICES = COMPOSE['services']
PROPOSER = SERVICES['memory-proposer']


def networks_of(service):
    networks = service.get('networks', [])
    return set(networks) if isinstance(networks, list) else set(networks)


def test_the_proposer_is_only_on_an_internal_network():
    assert networks_of(PROPOSER) == {'proposer-internal'}
    assert COMPOSE['networks']['proposer-internal'] == {'internal': True}
    assert 'network_mode' not in PROPOSER


def test_only_memory_semantics_joins_the_proposers_network():
    joined = {name for name, service in SERVICES.items() if 'proposer-internal' in networks_of(service)}
    assert joined == {'memory-proposer', 'memory-semantics'}


def test_memory_semantics_stays_on_vertair_as_semantics():
    networks = SERVICES['memory-semantics']['networks']
    assert networks['vertair'] == {'aliases': ['semantics']}


def test_the_proposer_publishes_no_port_and_holds_no_credential():
    for key in ('ports', 'env_file', 'environment', 'volumes', 'secrets'):
        assert key not in PROPOSER, key


def test_the_proposer_has_its_own_image():
    assert PROPOSER['build'] == './proposer'
    assert PROPOSER['image'] == 'vertair-memory-proposer'
    assert PROPOSER['container_name'] == 'memory-proposer'


def test_memory_semantics_waits_only_for_the_proposer_to_start():
    assert SERVICES['memory-semantics']['depends_on']['memory-proposer'] == {'condition': 'service_started'}
    assert 'healthcheck' not in PROPOSER


def test_memory_semantics_addresses_the_runtime_and_the_status_route_on_their_ports():
    environment = dict(entry.split('=', 1) for entry in SERVICES['memory-semantics']['environment'])
    assert environment['MEMORY_PROPOSER_URL'] == f'http://memory-proposer:{reporter.RUNTIME_PORT}'
    assert environment['MEMORY_PROPOSER_STATUS_URL'] == f'http://memory-proposer:{reporter.STATUS_PORT}/status'
