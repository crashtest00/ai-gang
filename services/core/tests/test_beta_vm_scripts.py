"""
canonical-delivery-state.md REQ-08 — the Beta VM's forced command and
preview scripts take the canonical work-item id, and no tracker-key shape
is accepted or produced any more.

Each script is RUN here (as test_field_id_scripts.py runs the field-id
provisioning scripts), against a stubbed `docker` that records every
invocation and reports success, so the script's own argument-validation and
label/filter wiring is the enforcement point — not a Python re-implementation
of its regex. No test here talks to a Beta VM.

v9.0's squash list adds, each run the same way through its real entry point:

- BF-010: the web template listens on the 8080 the deploy scripts route to,
  and the agent definitions state that contract.
- BF-011: deploy.sh and preview-deploy.sh report success only after the app
  answers through Traefik within a bounded wait (a stubbed `curl` plays
  Traefik), and the Jenkinsfile template publishes `beta_deployed` only after
  its deploy step succeeded.
- BF-013: every Beta and Prod `ssh` step in jenkins.yaml's release jobs and
  in the Jenkinsfile template binds the `deploy-ssh-key` credential and checks
  the host key against the recorded known_hosts (each step's shell text is
  run against a stubbed `ssh`), and setup-beta-vm.sh records the host keys and
  registers the key (run against stubbed `ssh`, `scp`, `ssh-keygen`, `ip` and
  `docker`; no key material exists anywhere in these tests).
- BF-028: the links the scripts report follow the Beta configuration: the
  tunnel's HTTPS address when BETA_TUNNEL_INGRESS=yes, Traefik's address and
  port otherwise.
"""

from __future__ import annotations

import os
import re
import stat
import subprocess
import time
import uuid
from pathlib import Path

import pytest

REPO_ROOT = Path(__file__).resolve().parents[3]
DEPLOY_DIR = REPO_ROOT / 'beta-vm' / 'deploy'
JENKINS_YAML = REPO_ROOT / 'jenkins' / 'jenkins.yaml'
JENKINS_COMPOSE = REPO_ROOT / 'jenkins' / 'docker-compose.yml'
JENKINSFILE_TEMPLATE = REPO_ROOT / 'setup' / 'Jenkinsfile.template'
SETUP_BETA_VM = REPO_ROOT / 'scripts' / 'setup-beta-vm.sh'

A_WORK_ITEM_ID = str(uuid.uuid4())
A_JIRA_KEY = 'GANG-42'  # the shape REQ-08 retires — ISSUE_KEY_RE used to accept this


@pytest.fixture
def docker_stub(tmp_path):
    """A PATH whose `docker` records its full argument list (one line per
    invocation) to DOCKER_LOG and answers every call as a success: `image
    inspect` reports the image exists, `run`/`rm` succeed, and `ps -a
    --filter ...` echoes back one matching container name derived from
    this fixture's own `--filter name=` argument, so a test can drive a
    teardown's removal branch without a real Docker daemon."""
    bin_dir = tmp_path / 'bin'
    bin_dir.mkdir()
    log_file = tmp_path / 'docker.log'
    docker = bin_dir / 'docker'
    docker.write_text(
        '#!/usr/bin/env bash\n'
        f'echo "$@" >> "{log_file}"\n'
        'case "$1" in\n'
        '  image) exit 0 ;;\n'
        '  rm) exit 0 ;;\n'
        '  run) echo "fake-container-id"; exit 0 ;;\n'
        '  ps)\n'
        '    name_filter=""\n'
        '    for arg in "$@"; do\n'
        '      case "$arg" in name=*) name_filter="${arg#name=}" ;; esac\n'
        '    done\n'
        '    echo "${name_filter}fake-sha"\n'
        '    ;;\n'
        '  *) exit 0 ;;\n'
        'esac\n'
    )
    docker.chmod(0o755)
    # deploy.sh fetches and checks out the SHA before building.
    git = bin_dir / 'git'
    git.write_text('#!/usr/bin/env bash\nexit 0\n')
    git.chmod(0o755)
    # Plays Traefik for the readiness probe: logs its arguments and answers
    # CURL_STUB_CODES, a space-separated list consumed one per call (the last
    # one repeats), as `curl -w '%{http_code}'` would print the status.
    # 000 is a refused connection, which curl reports with exit 7.
    curl_log = tmp_path / 'curl.log'
    curl = bin_dir / 'curl'
    curl.write_text(
        '#!/usr/bin/env bash\n'
        f'echo "$@" >> "{curl_log}"\n'
        f'n=$(wc -l < "{curl_log}")\n'
        'set -- ${CURL_STUB_CODES:-200}\n'
        'if (( n > $# )); then n=$#; fi\n'
        'code="${!n}"\n'
        'printf "%s" "$code"\n'
        '[ "$code" = 000 ] && exit 7\n'
        'exit 0\n'
    )
    curl.chmod(0o755)
    return bin_dir, log_file


def run_forced_command(command: str, docker_stub, *, extra_env: dict | None = None) -> subprocess.CompletedProcess:
    bin_dir, _log_file = docker_stub
    env = {
        **os.environ,
        'PATH': f'{bin_dir}:{os.environ["PATH"]}',
        'SSH_ORIGINAL_COMMAND': command,
        'PREVIEW_DOMAIN': 'preview.example.com',
        **(extra_env or {}),
    }
    return subprocess.run(
        ['bash', str(DEPLOY_DIR / 'forced-command.sh')],
        env=env, capture_output=True, text=True, timeout=30,
    )


def test_preview_deploy_accepts_the_canonical_work_item_id(docker_stub):
    _bin_dir, log_file = docker_stub
    result = run_forced_command(f'preview-deploy hello-world abc1234 {A_WORK_ITEM_ID}', docker_stub)

    assert result.returncode == 0, result.stderr
    assert 'Preview live:' in result.stdout
    log = log_file.read_text()
    assert f'work_item={A_WORK_ITEM_ID}' in log, 'the preview container is labelled by the canonical id'
    assert 'issue=' not in log, 'no tracker-key label is written any more (REQ-08)'


def test_preview_deploy_refuses_a_jira_key_shaped_third_argument(docker_stub):
    result = run_forced_command(f'preview-deploy hello-world abc1234 {A_JIRA_KEY}', docker_stub)

    assert result.returncode == 1
    assert 'Refused' in result.stderr
    _bin_dir, log_file = docker_stub
    assert not log_file.exists() or log_file.read_text() == '', \
        'a refused command execs nothing, so docker is never invoked'


def test_preview_teardown_by_work_item_accepts_the_canonical_id_and_filters_on_it(docker_stub):
    _bin_dir, log_file = docker_stub
    result = run_forced_command(f'preview-teardown-by-work-item hello-world {A_WORK_ITEM_ID}', docker_stub)

    assert result.returncode == 0, result.stderr
    assert 'Torn down' in result.stdout
    log = log_file.read_text()
    assert f'label=work_item={A_WORK_ITEM_ID}' in log
    assert 'label=issue=' not in log, 'no tracker-key filter is used any more (REQ-08)'


def test_preview_teardown_by_work_item_refuses_a_jira_key_shaped_second_argument(docker_stub):
    result = run_forced_command(f'preview-teardown-by-work-item hello-world {A_JIRA_KEY}', docker_stub)

    assert result.returncode == 1
    assert 'Refused' in result.stderr


def test_the_retired_operation_name_is_gone():
    """`preview-teardown-by-issue` (the SSH operation name, not just the
    script file) is renamed with its script (REQ-08)."""
    text = (DEPLOY_DIR / 'forced-command.sh').read_text()
    assert 'preview-teardown-by-issue' not in text
    assert 'preview-teardown-by-work-item' in text


# ---- BF-011 / BF-028: deploys succeed only when the app answers, and report
# ---- the link the Beta configuration gives ----------------------------------

A_SHA = 'abc1234'


def curl_calls(docker_stub) -> list[str]:
    bin_dir, _log_file = docker_stub
    log = bin_dir.parent / 'curl.log'
    return log.read_text().splitlines() if log.exists() else []


def run_deploy(docker_stub, **env) -> subprocess.CompletedProcess:
    return run_forced_command(f'deploy hello-world {A_SHA}', docker_stub,
                              extra_env={'BETA_DOMAIN': 'beta.example.com', **env})


def run_preview(docker_stub, **env) -> subprocess.CompletedProcess:
    return run_forced_command(f'preview-deploy hello-world {A_SHA} {A_WORK_ITEM_ID}', docker_stub, extra_env=env)


def test_deploy_reports_success_once_the_app_answers_through_traefik(docker_stub):
    _bin_dir, log_file = docker_stub
    result = run_deploy(docker_stub)

    assert result.returncode == 0, result.stderr
    assert result.stdout.splitlines()[-1] == 'BETA_URL=http://hello-world.beta.example.com:8181'
    assert 'loadbalancer.server.port=8080' in log_file.read_text(), 'Traefik routes to the 8080 port contract'
    probe = curl_calls(docker_stub)
    assert len(probe) == 1
    assert 'Host: hello-world.beta.example.com' in probe[0], 'the probe goes through Traefik by the routed host name'
    assert 'http://127.0.0.1:8181/' in probe[0]


@pytest.mark.parametrize('traefik_answer', ['000', '404', '502', '503', '504'])
def test_deploy_exits_non_zero_when_the_container_never_listens(docker_stub, traefik_answer):
    """BF-011's verify case: a container that never listens leaves Traefik
    refusing (000), routing nowhere yet (404) or failing to reach it (502-504);
    deploy.sh must fail and must not report a deployment or a link."""
    result = run_deploy(docker_stub, CURL_STUB_CODES=traefik_answer, DEPLOY_READY_TIMEOUT='0')

    assert result.returncode != 0
    assert 'Deployed' not in result.stdout
    assert 'BETA_URL=' not in result.stdout
    assert 'did not answer through Traefik' in result.stderr
    assert f'last status {traefik_answer}' in result.stderr


def test_deploy_waits_for_the_app_and_then_succeeds(docker_stub):
    result = run_deploy(docker_stub, CURL_STUB_CODES='000 502 200', DEPLOY_READY_TIMEOUT='30')

    assert result.returncode == 0, result.stderr
    assert len(curl_calls(docker_stub)) == 3, 'it polls until the app answers'
    assert result.stdout.splitlines()[-1].startswith('BETA_URL=')


def test_deploy_wait_is_bounded(docker_stub):
    started = time.monotonic()
    result = run_deploy(docker_stub, CURL_STUB_CODES='502', DEPLOY_READY_TIMEOUT='3')
    elapsed = time.monotonic() - started

    assert result.returncode != 0
    assert len(curl_calls(docker_stub)) >= 2, 'it retries within the bound'
    assert elapsed < 20, f'gave up after {elapsed:.1f}s, not near its 3s bound'


def test_preview_deploy_reports_success_once_the_app_answers(docker_stub):
    result = run_preview(docker_stub)

    assert result.returncode == 0, result.stderr
    assert result.stdout.splitlines()[-1] == f'PREVIEW_URL=http://rc-{A_SHA}.preview.example.com:8181'
    assert f'Host: rc-{A_SHA}.preview.example.com' in curl_calls(docker_stub)[0]


def test_preview_deploy_exits_non_zero_when_the_container_never_listens(docker_stub):
    result = run_preview(docker_stub, CURL_STUB_CODES='502', DEPLOY_READY_TIMEOUT='0')

    assert result.returncode != 0
    assert 'Preview live' not in result.stdout
    assert 'PREVIEW_URL=' not in result.stdout


@pytest.mark.parametrize('runner,host', [
    (run_deploy, 'hello-world.beta.example.com'),
    (run_preview, f'rc-{A_SHA}.preview.example.com'),
])
def test_the_link_is_the_tunnels_https_address_when_it_is_configured(docker_stub, runner, host):
    result = runner(docker_stub, BETA_TUNNEL_INGRESS='yes')

    assert result.returncode == 0, result.stderr
    assert result.stdout.splitlines()[-1].split('=', 1)[1] == f'https://{host}'


@pytest.mark.parametrize('runner,host', [
    (run_deploy, 'hello-world.beta.example.com'),
    (run_preview, f'rc-{A_SHA}.preview.example.com'),
])
def test_the_link_is_traefiks_address_and_port_without_a_tunnel(docker_stub, runner, host):
    result = runner(docker_stub, BETA_TUNNEL_INGRESS='no', BETA_VM_TRAEFIK_PORT='9181')

    assert result.returncode == 0, result.stderr
    assert result.stdout.splitlines()[-1].split('=', 1)[1] == f'http://{host}:9181'
    assert 'http://127.0.0.1:9181/' in curl_calls(docker_stub)[0], 'the probe uses the configured Traefik port'


# ---- BF-010: the web template's port ---------------------------------------

WEB_DIR = REPO_ROOT / 'templates' / 'web'


def test_the_web_template_image_listens_on_8080():
    dockerfile = (WEB_DIR / 'Dockerfile').read_text()
    assert re.search(r'^ENV PORT=8080$', dockerfile, re.M)
    assert re.search(r'^EXPOSE 8080$', dockerfile, re.M)
    assert '3000' not in dockerfile


def test_the_web_template_server_defaults_to_8080(tmp_path):
    """Runs the real server.js as its own entry point with PORT unset.
    `express` is not installed in the template, so a preload answers
    `require('express')` with a recorder whose listen() prints the port it
    was given and exits, instead of opening a socket."""
    preload = tmp_path / 'fake-express.js'
    preload.write_text(
        "const Module = require('module');\n"
        "const load = Module._load;\n"
        "Module._load = function (request, ...rest) {\n"
        "  if (request !== 'express') return load.call(this, request, ...rest);\n"
        "  const express = () => ({ use() {}, get() {}, listen(port) { console.log(`PORT=${port}`); process.exit(0); } });\n"
        "  express.static = () => () => {};\n"
        "  return express;\n"
        "};\n"
    )
    env = {k: v for k, v in os.environ.items() if k != 'PORT'}
    result = subprocess.run(['node', '--require', str(preload), str(WEB_DIR / 'server.js')],
                            env=env, capture_output=True, text=True, timeout=30)

    assert result.returncode == 0, result.stderr
    assert result.stdout.strip() == 'PORT=8080'


@pytest.mark.parametrize('role', ['backend', 'frontend', 'devops'])
def test_the_agent_definitions_state_the_port_contract(role):
    text = (REPO_ROOT / 'setup' / 'modules' / 'core' / 'instructions' / f'{role}-agent.md').read_text()
    assert 'ENV PORT=8080' in text and 'EXPOSE 8080' in text, role
    # F3's "Requesting an Artifact" section is not where the contract lives.
    artifact_section = re.search(r'^## Requesting an Artifact\n.*?(?=^## )', text, re.M | re.S)
    if artifact_section:
        assert '8080' not in artifact_section.group(0)


# ---- BF-013: every deploy ssh step uses the deploy key and a recorded host key

DEPLOY_BINDING = ("withCredentials([sshUserPrivateKey(credentialsId: 'deploy-ssh-key', "
                  "keyFileVariable: 'DEPLOY_KEY')]) {")
KNOWN_HOSTS_IN_JENKINS = '/run/vertair/deploy/known_hosts'
SSH_INVOCATION = re.compile(r"\bssh (-|\S+@)")


def job_text(name: str) -> str:
    """One pipelineJob's text in jenkins.yaml, up to the next job entry."""
    yaml = JENKINS_YAML.read_text()
    start = yaml.index(f"pipelineJob('{name}')")
    end = yaml.find('\n  - script: |', start)
    return yaml[start:end if end != -1 else len(yaml)]


def ssh_steps(text: str) -> list[str]:
    """The shell text of every single-quoted `sh` step that runs ssh, each
    asserted to sit directly inside the deploy-key binding. The text reaches
    the shell verbatim: it holds no `${` for JCasC to substitute and no
    backslash for Job DSL's script literal to consume."""
    lines = text.splitlines()
    steps = []
    for i, line in enumerate(lines):
        m = re.search(r"sh(?:\(script: |\s)'([^']*)'", line)
        if not m or not SSH_INVOCATION.search(m.group(1)):
            continue
        previous = next(lines[j].strip() for j in range(i - 1, -1, -1) if lines[j].strip())
        assert previous == DEPLOY_BINDING, f'ssh step not bound to deploy-ssh-key: {line.strip()}'
        assert '${' not in m.group(1) and '\\' not in m.group(1)
        steps.append(m.group(1))
    assert len(steps) == len(SSH_INVOCATION.findall(text)), 'every ssh invocation is a checked step'
    return steps


@pytest.fixture
def ssh_stub(tmp_path):
    """A PATH whose `ssh` logs its argument vector one per line, prints
    SSH_STUB_OUTPUT and exits SSH_STUB_EXIT."""
    bin_dir = tmp_path / 'sshbin'
    bin_dir.mkdir()
    log = tmp_path / 'ssh.args'
    ssh = bin_dir / 'ssh'
    ssh.write_text(
        '#!/usr/bin/env bash\n'
        f'printf "%s\\n" "$@" > "{log}"\n'
        'printf "%s" "${SSH_STUB_OUTPUT:-}"\n'
        'exit "${SSH_STUB_EXIT:-0}"\n'
    )
    ssh.chmod(0o755)
    return bin_dir, log


STEP_ENV = {
    'DEPLOY_KEY': '/tmp/jenkins-bound-key', 'BETA_VM_HOST': 'beta.internal', 'PROD_VM_HOST': 'prod.internal',
    'PROJECT_NAME': 'hello-world', 'CANDIDATE_SHA': A_SHA, 'PROMOTE_SHA': A_SHA, 'WORK_ITEM_ID': A_WORK_ITEM_ID,
}


def run_step(script: str, ssh_stub, workdir: Path, **env) -> tuple[subprocess.CompletedProcess, list[str]]:
    """Runs a step's shell text as Jenkins' `sh` does (`sh -xe`)."""
    bin_dir, log = ssh_stub
    result = subprocess.run(['sh', '-xe', '-c', script], cwd=workdir, capture_output=True, text=True, timeout=30,
                            env={**os.environ, 'PATH': f'{bin_dir}:{os.environ["PATH"]}', **STEP_ENV, **env})
    return result, (log.read_text().splitlines() if log.exists() else [])


def assert_deploy_ssh(argv: list[str], destination: str, command: list[str]):
    assert argv[:2] == ['-i', STEP_ENV['DEPLOY_KEY']], 'the bound deploy key, explicitly'
    options = {argv[i + 1] for i, a in enumerate(argv[:-1]) if a == '-o'}
    assert {'IdentitiesOnly=yes', 'BatchMode=yes', 'StrictHostKeyChecking=yes',
            f'UserKnownHostsFile={KNOWN_HOSTS_IN_JENKINS}'} <= options
    at = argv.index(destination)
    assert argv[at + 1:] == command


def test_the_release_jobs_run_every_ssh_step_with_the_deploy_key(ssh_stub, tmp_path):
    expected = {
        'release-candidate': [
            ('beta-deploy@beta.internal', ['preview-deploy', 'hello-world', A_SHA, A_WORK_ITEM_ID]),
        ],
        'production-promote': [
            ('prod-deploy@prod.internal', ['deploy', 'hello-world', A_SHA]),
            ('beta-deploy@beta.internal', ['preview-teardown', 'hello-world', A_SHA]),
        ],
    }
    for job, calls in expected.items():
        steps = ssh_steps(job_text(job))
        assert len(steps) == len(calls), job
        for script, (destination, command) in zip(steps, calls):
            result, argv = run_step(script, ssh_stub, tmp_path)
            assert result.returncode == 0, result.stderr
            assert_deploy_ssh(argv, destination, command)


def test_the_preview_step_fails_with_ssh_and_reports_the_scripts_own_link(ssh_stub, tmp_path):
    """The preview link is the PREVIEW_URL line preview-deploy.sh prints;
    jenkins.yaml no longer builds one. A failed preview deploy fails the step
    (and so the job) with the remote output still in the log."""
    [script] = ssh_steps(job_text('release-candidate'))
    output = 'Preview live: http://rc-abc1234.preview.example.com:8181\nPREVIEW_URL=http://rc-abc1234.preview.example.com:8181\n'
    result, _argv = run_step(script, ssh_stub, tmp_path, SSH_STUB_OUTPUT=output)
    assert result.returncode == 0
    assert (tmp_path / 'preview-deploy.out').read_text() == output
    assert 'PREVIEW_URL=http://rc-abc1234' in result.stdout

    result, _argv = run_step(script, ssh_stub, tmp_path, SSH_STUB_OUTPUT='Preview failed\n', SSH_STUB_EXIT='1')
    assert result.returncode == 1
    assert 'Preview failed' in result.stdout

    job = job_text('release-candidate')
    assert "readFile('preview-deploy.out').readLines().find { it.startsWith('PREVIEW_URL=') }" in job
    assert "env.PREVIEW_URL = reported.substring('PREVIEW_URL='.length())" in job
    assert 'https://' not in job.split("stage('Deploy SHA-pinned preview")[1].split("stage('Trigger native")[0]


def test_the_deploy_credential_and_known_hosts_are_the_files_compose_mounts():
    yaml = JENKINS_YAML.read_text()
    compose = JENKINS_COMPOSE.read_text()
    credential = re.search(r'- basicSSHUserPrivateKey:\n((?:\s{14}.*\n)+)', yaml)
    assert credential, 'jenkins.yaml defines the deploy key as an SSH private key credential'
    assert 'id: "deploy-ssh-key"' in credential.group(1)
    key_path = re.search(r'privateKey: "\$\{readFile:([^}]+)\}"', credential.group(1)).group(1)

    def mount_target(variable):
        m = re.search(r'source: \$\{' + variable + r':-/dev/null\}\n\s+target: (\S+)\n\s+read_only: true', compose)
        assert m, f'{variable} is not mounted read-only'
        return m.group(1)

    assert mount_target('DEPLOY_SSH_KEY_FILE') == key_path
    assert mount_target('DEPLOY_KNOWN_HOSTS_FILE') == KNOWN_HOSTS_IN_JENKINS
    assert compose.count('create_host_path: false') == 2, 'a missing key or known_hosts file stops `up`'
    assert '- PREVIEW_DOMAIN' not in compose, 'the preview link comes from the Beta VM, not Jenkins'


# ---- BF-011 / BF-013: the Jenkinsfile template's Beta deploy -----------------

def test_the_template_deploys_to_beta_with_the_deploy_key(ssh_stub, tmp_path):
    text = JENKINSFILE_TEMPLATE.read_text()
    at = text.index('deploy "$PROJECT_NAME" "$PROMOTE_SHA"')
    before = text[:text.rfind("'''", 0, at)].rstrip().splitlines()
    assert before[-1].strip() == "sh", 'the deploy is a multi-line sh step'
    assert before[-2].strip() == DEPLOY_BINDING
    script = text[text.rfind("'''", 0, at) + 3:text.find("'''", at)].replace('\\\\', '\\')

    output = 'Deployed hello-world\nBETA_URL=http://hello-world.beta.example.com:8181\n'
    result, argv = run_step(script, ssh_stub, tmp_path, SSH_STUB_OUTPUT=output)
    assert result.returncode == 0, result.stderr
    assert_deploy_ssh(argv, 'beta-deploy@beta.internal', ['deploy', 'hello-world', A_SHA])
    assert (tmp_path / '.beta-deploy.out').read_text() == output

    result, _argv = run_step(script, ssh_stub, tmp_path, SSH_STUB_OUTPUT='Deploy failed\n', SSH_STUB_EXIT='1')
    assert result.returncode == 1, 'a failed deploy fails the step, so the build stops before BETA_DEPLOYED is set'
    assert 'Deploy failed' in result.stdout


def test_the_template_publishes_beta_deployed_only_after_its_deploy_succeeded():
    text = JENKINSFILE_TEMPLATE.read_text()
    deploy_stage = text[text.index("stage('Promote to beta and deploy')"):text.index("stage('Publish the beta deployment')")]
    publish_stage = text[text.index("stage('Publish the beta deployment')"):text.index('  post {')]

    deploy_step = deploy_stage.index('deploy "$PROJECT_NAME" "$PROMOTE_SHA"')
    flag = deploy_stage.index("env.BETA_DEPLOYED = 'true'")
    assert deploy_step < flag, 'the flag is set only after the deploy step returned'
    assert deploy_stage.count('env.BETA_DEPLOYED') == 1
    assert "env.BETA_URL = reported.substring('BETA_URL='.length())" in deploy_stage
    assert "echo 'TODO: deploy" not in deploy_stage
    assert re.search(r"when \{ expression \{ env\.PIPELINE_KIND == 'dev' && env\.BETA_DEPLOYED == 'true' \} \}", publish_stage)
    assert 'yourdomain.com' not in text
    assert 'https://' not in deploy_stage + publish_stage


# ---- BF-013: provisioning records the host key and registers the deploy key -

@pytest.fixture
def provisioning(tmp_path):
    """setup-beta-vm.sh's world, stubbed: a HOME with ~/vertair/.env, an
    admin `ssh` that logs every call (and the stdin of each `bash -s`) and
    answers the host-key read with two public host keys, plus `scp`,
    `ssh-keygen` (writes placeholder text, not a key), `ip` and `docker`."""
    home = tmp_path / 'home'
    (home / '.ssh').mkdir(parents=True)
    (home / 'vertair').mkdir()
    env_file = home / 'vertair' / '.env'
    env_file.write_text(
        'BETA_VM_HOST=beta.internal\nBETA_VM_ADMIN_USER=admin\n'
        'PREVIEW_DOMAIN=preview.example.com\nBETA_DOMAIN=beta.example.com\n'
    )
    sock = tmp_path / 'docker.sock'
    sock.write_text('')
    logs = tmp_path / 'logs'
    logs.mkdir()
    bin_dir = tmp_path / 'bin'
    bin_dir.mkdir()
    stubs = {
        'ssh': (
            f'printf "%s\\n" "$*" >> "{logs}/ssh.log"\n'
            'last="${@: -1}"\n'
            'case "$last" in\n'
            f'  *"bash -s"*) cat >> "{logs}/ssh-stdin.log" ;;\n'
            '  *ssh_host_*) printf "%s\\n" "ssh-ed25519 AAAAhosted25519 root@beta" "ecdsa-sha2-nistp256 AAAAhostecdsa root@beta" ;;\n'
            'esac\n'
        ),
        'scp': f'printf "%s\\n" "$*" >> "{logs}/scp.log"\n',
        'ssh-keygen': (
            'while [ $# -gt 0 ]; do [ "$1" = -f ] && f="$2"; shift; done\n'
            'printf "placeholder, not a key\\n" > "$f"; chmod 600 "$f"\n'
            'printf "ssh-ed25519 AAAAdeploypublic jenkins-beta-deploy\\n" > "$f.pub"\n'
        ),
        'ip': 'echo "beta.internal via 10.0.0.1 dev eth0 src 10.0.0.2 uid 1000"\n',
        'docker': (
            'case "$1" in\n'
            '  inspect) printf "%s" "${JENKINS_RUNNING:-}" ;;\n'
            f'  compose) printf "%s | key=%s known=%s\\n" "$*" "$DEPLOY_SSH_KEY_FILE" "$DEPLOY_KNOWN_HOSTS_FILE" >> "{logs}/compose.log" ;;\n'
            'esac\n'
        ),
    }
    for name, body in stubs.items():
        path = bin_dir / name
        path.write_text('#!/usr/bin/env bash\n' + body + 'exit 0\n')
        path.chmod(0o755)

    def run(**env):
        return subprocess.run(
            ['bash', str(SETUP_BETA_VM)], stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=60,
            env={'PATH': f'{bin_dir}:{os.environ["PATH"]}', 'HOME': str(home), 'DOCKER_SOCK': str(sock), **env},
        )

    return {'run': run, 'home': home, 'env_file': env_file, 'sock': sock, 'logs': logs}


def test_provisioning_records_the_beta_host_keys_and_registers_the_deploy_key(provisioning):
    home, logs = provisioning['home'], provisioning['logs']
    known_hosts = home / 'vertair' / 'deploy-known-hosts'
    known_hosts.write_text('prod.internal ssh-ed25519 AAAAprod\nbeta.internal ssh-rsa AAAAstale\n')

    result = provisioning['run'](JENKINS_RUNNING='true')
    assert result.returncode == 0, result.stdout + result.stderr

    key = home / '.ssh' / 'beta-deploy-jenkins'
    assert known_hosts.read_text().splitlines() == [
        'prod.internal ssh-ed25519 AAAAprod',
        'beta.internal ssh-ed25519 AAAAhosted25519',
        'beta.internal ecdsa-sha2-nistp256 AAAAhostecdsa',
    ], "the Beta VM's recorded host keys replace its old line; other hosts' lines stay"
    assert "admin@beta.internal cat /etc/ssh/ssh_host_*_key.pub" in (logs / 'ssh.log').read_text(), \
        'read over the admin connection'

    env_text = provisioning['env_file'].read_text()
    assert f'DEPLOY_SSH_KEY_FILE={key}\n' in env_text
    assert f'DEPLOY_KNOWN_HOSTS_FILE={known_hosts}\n' in env_text

    mode = key.stat()
    assert stat.S_IMODE(mode.st_mode) == 0o640
    assert mode.st_gid == provisioning['sock'].stat().st_gid, "readable through the Docker socket's group"

    compose = (logs / 'compose.log').read_text().splitlines()
    assert len(compose) == 1
    assert f'compose -f {REPO_ROOT}/jenkins/docker-compose.yml up -d --force-recreate' in compose[0]
    assert f'key={key} known={known_hosts}' in compose[0], 'Jenkins is recreated with both paths exported'


def test_provisioning_writes_the_link_configuration_to_the_beta_vm(provisioning):
    result = provisioning['run'](BETA_TUNNEL_INGRESS='yes')
    assert result.returncode == 0, result.stdout + result.stderr

    ssh_log = (provisioning['logs'] / 'ssh.log').read_text()
    assert 'BETA_TUNNEL_INGRESS=yes' in ssh_log and 'BETA_VM_TRAEFIK_PORT=8181' in ssh_log
    remote = (provisioning['logs'] / 'ssh-stdin.log').read_text()
    env_file_body = remote.split('<<ENVFILE\n', 1)[1].split('\nENVFILE\n', 1)[0]
    assert env_file_body.splitlines() == [
        'PREVIEW_DOMAIN=${PREVIEW_DOMAIN}', 'BETA_DOMAIN=${BETA_DOMAIN}',
        'BETA_VM_TRAEFIK_PORT=${BETA_VM_TRAEFIK_PORT}', 'BETA_TUNNEL_INGRESS=${BETA_TUNNEL_INGRESS}',
    ], '/opt/beta-deploy/env carries what deploy.sh and preview-deploy.sh derive the links from'
    assert not (provisioning['logs'] / 'compose.log').exists(), 'a Jenkins that is not running is not started'


def test_provisioning_refuses_an_unknown_tunnel_setting(provisioning):
    result = provisioning['run'](BETA_TUNNEL_INGRESS='maybe')

    assert result.returncode == 1
    assert 'BETA_TUNNEL_INGRESS' in result.stderr
    assert not (provisioning['logs'] / 'ssh.log').exists(), 'nothing is touched before the check'
