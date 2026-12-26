# Vertair - Claude Instructions

**Purpose**: Guide for Claude to walk a human through setting up a new Vertair project and providing ongoing support. This is an AI-facing document.

**Scope**: From first conversation through initial end-to-end test, plus continuing support for running projects.

**Intended audience**: Claude Code. Steps marked `[HUMAN]` require manual action in a web UI and cannot be performed via script or API.

**Two different repos, don't conflate them**: the **platform repo**
(`vertair` — this codebase: ScrumMaster, Jenkins config, setup scripts, agent
definitions) is cloned once per Dev VM before Phase 0 begins. The **project
repo** (e.g. `hello-desktop`) is a separate, brand-new repo created in Phase
3.0 that holds the actual application being built — credentials and
clone/push access for one never carry over to the other.

**Which branch to clone**: per `docs/git-strategy.md`, this repo's permanent
branches are `dev`, `beta`, and `prod`; there is no `main`. `beta` holds a
release candidate under validation and is not for operators. Ask the human
which of the other two they want before cloning:

- `prod` — latest released code. Default choice for most operators.
- `dev` — latest in-progress work, not yet released. Choose this only if you
  specifically need an unreleased feature or fix.

```bash
git clone -b prod https://github.com/vertair-ai/vertair.git ~/vertair   # or: -b dev
```

---

## How to Use This Guide

Read through Phase 0 first — it determines the project topology, which shapes every subsequent step. Phases 1 and 2 have skip conditions; always check them. Phase 3 runs once, for the project's one repository. Phase 4 is written per-project based on Phase 0 output.

**Before running any stretch of this unattended** (no human present to answer permission prompts): Claude Code's default (Manual) permission mode prompts on first use of each tool, which stalls with nobody there to approve it. Switch the session to an auto-approving permission mode first, or be prepared to approve prompts individually for the rest of the run. Which mode fits depends on how disposable the environment is — the project container from Phase 3.2 is recreated per project, so `bypassPermissions` (`--dangerously-skip-permissions`) is a reasonable fit there; the Dev VM itself (Phase 2) is always-on and shared, not disposable, so prefer `auto` or `dontAsk` with a pre-approved allowlist (`--allowedTools`) instead. This is the operator's own call to make before starting — nothing in this guide or the graphs it links to generates, writes, or deletes any `.claude/settings*` file on your behalf.

---

## Platform Startup

*This is how Vertair itself is brought up on a machine. Everything after
it — Phases 0 to 4 — is how a customer project is set up on a running
Vertair. Platform startup performs that project setup once, unattended, for
the one project its configuration names.*

An operator with Docker and `jq` installed, a Claude credential (an Anthropic API
key for `authMethod` `api-key`, or an OAuth token from `claude setup-token`
for `oauth-token`), and an empty GitHub repository already created for the project reaches a running
Vertair in six steps and one command:

1. Clone Vertair.
2. `cp vertair.config.template.json vertair.config.json` and fill it in.
3. `cp .env.template .env` and fill it in.
4. `docker compose up --exit-code-from vertair` at the repository root, in
   the foreground.
5. Wait. Initialization streams to the terminal until it finishes, and the
   command's exit status is the Vertair container's: 0 means Vertair is up,
   anything else means a step failed and the log says which.
6. Open Django admin at `http://127.0.0.1:9100/django-admin/`, log in at
   `/accounts/login/` (where it sends you) with the `VERTAIR_ADMIN_USER`
   account's password, enrol an authenticator app at the first login
   (a code from the app is part of every later login), and write stories.

There is no command to run between steps 4 and 6.

### What step 4 starts

`docker compose up --exit-code-from vertair` builds and starts exactly one
container, the Vertair container, and returns that container's exit status
as its own (`--exit-code-from` is what makes Compose do that; without it
Compose returns 0 whatever the container did). It is a client of the operator's own Docker daemon, not a host
for a second one: the root `docker-compose.yml` gives it the daemon's
socket and mounts the checkout at the checkout's own host path, with the
working directory to match, so that the per-service compose files'
relative bind mounts resolve on the host. Every other container Vertair
runs is created by this container's initialization, as a sibling on that
same daemon.

Its entrypoint (`scripts/startup/entrypoint.sh`) validates the
configuration and the environment file before anything else exists, then
runs the Initialization Agent — Claude Code, unsupervised, with
permission prompts bypassed — against the ordered steps below. The
container exits when initialization finishes, and does not restart.

That agent gets one non-interactive turn, and the run ends when the turn
does: it is told to run every step in the foreground and wait, because a
step left running in the background is abandoned half-done the moment the
turn ends. It is also run with no settings source loaded, so the
`CLAUDE.md` and `.claude/settings.json` in the checkout — which are
addressed to people and agents developing Vertair, and ask for branches,
pull requests and backgrounded commands — are not loaded into it. The
prompt the entrypoint builds is the whole of what it is told.

### The ordered steps

Each of these is a script. The agent invokes them in this order; it does
not decide what they do. `scripts/startup/steps.sh` is the list, and is
what the container builds the agent's own instructions from.

| # | Script | What it does |
| --- | --- | --- |
| 1 | `scripts/startup/create-network.sh` | Create the vertair Docker network if it does not already exist |
| 2 | `scripts/startup/start-redis.sh` | Start Redis |
| 3 | `scripts/startup/start-core.sh` | Build and start the core service and apply its database migrations |
| 4 | `scripts/startup/create-admin.sh` | Create the Django admin account from .env |
| 5 | `scripts/startup/start-scrummaster.sh` | Build and start ScrumMaster |
| 6 | `scripts/startup/start-memory.sh` | Create the shared harness volume, then build and start Memory without its indexer or semantic layer |
| 7 | `scripts/startup/initialize-project.sh` | Initialize the configured project from the configuration |
| 8 | `scripts/startup/install-project-dockerfile.sh` | Install the project container's Dockerfile from its stack's template |
| 9 | `scripts/startup/start-project.sh` | Build and start the project container, reload the services that read the project list at startup, start the PM Agents container, then start Memory's indexer and semantic layer |
| 10 | `scripts/startup/confirm-health.sh` | Confirm every service is healthy and record the admin address |

Before the first of them, the entrypoint has already run
`scripts/startup/validate-config.sh`, `scripts/startup/validate-env.sh`,
`scripts/startup/config-identity.sh` and `scripts/startup/derive-env.sh`
— validation, the checkout's recorded configuration, and each service's
own environment file derived from the platform `.env`.

### Where judgment belongs

The agent's judgment is for a step that fails, and for nothing else. A
routine step is the script's job.

- Do not re-ask or change the project name, deployment target, stack
  profile or repository URL. They were validated before the run started.
- When a step fails, diagnose it from its own output and from
  `docker logs` / `docker ps`. If the cause is something that can genuinely
  be put right — a transient pull failure, a container that needs another
  moment, a stale container from an earlier run — put it right and re-run
  that same script. Every script is safe to re-run.
- Never build a service by hand. Never write a compose file, a Dockerfile
  or an environment file yourself, and never substitute a different image,
  name or port for the one a script uses. A service that cannot be started
  by its script is a failure to report.
- When it cannot be put right, run
  `./scripts/startup/status.sh fail "<one-line reason>"` and stop. The run
  ends nonzero. That is the correct outcome; a hand-built substitute is
  not.

### Reading a run

Three things in the checkout, outside every container, and readable from
a second shell while the run is in progress:

- `.vertair/status.json` — the step in progress, every step's state, each
  service's health, and, on completion, the Django admin address (the
  login at `/accounts/login/` follows it). No
  credential is ever written here.
- `.vertair/startup.log` — each step's own progress lines, tailed live to
  the container's stdout. It is not the whole of what the container
  prints there: two banner lines print before that tail starts and are
  gone by the time it does, and the Initialization Agent's own output —
  its `claude --print` transcript — goes to `.vertair/agent.log` instead
  of here, apart from the bounded tail described next.
- `.vertair/agent.log` — everything the Initialization Agent printed,
  stdout and stderr together, written as it streams to the container's
  stdout rather than instead of it. An agent that stops partway through a
  step exits 0 like one that finished, so this file is the only account
  of what it was doing and whether it hit anything; without it that
  account left with the container. It is an unfiltered transcript, not
  lines a step chose to print, so it is written owner-readable only
  (0600). When a run ends with the record saying anything but complete,
  the last 40 lines of it are copied into `.vertair/startup.log` after
  the line reporting that, so the step log on its own shows the agent's
  last words.

`.vertair/config-identity.json` records the configuration this checkout
was initialized with. Running the same command again against an
already-initialized checkout verifies the existing services and
reconnects, creating no second project, network, account or container. A
run whose configuration differs from that record is refused before
anything changes.

All four stay in the checkout after the container exits, and nothing in
the flow deletes them — a failed run's record, log and agent transcript
are still there afterwards, and are what a later reader diagnoses it
from. Starting again does not overwrite them either: a new run moves the
previous run's record, log and transcript to `.vertair/previous/` first.
`.vertair/startup.log` is the step log that survives the container, not a
full copy of everything the container printed — see above for what it
leaves out, and `.vertair/agent.log` for the part of it the agent wrote.

### Which phases below this flow covers

Included, performed by the steps above: **2.1** (Redis), **2.2**
(ScrumMaster), **2.6** (Memory), **3.1** (project initialisation), **3.2** (container
setup), **3.3** (the project notes stub `init-project.sh` writes — filling
it in is still the operator's), **3.4** (Claude Code and git access in the
project container, exercised by the end-to-end test below) and **3.5**
(the agent runtime, which the project container's own entrypoint
starts on every start).

Not included, and left exactly as they are for an operator to add
afterwards: **Phase 1** (Jira), **2.0** (Cloudflare Tunnel), **2.3**
(Jenkins), **2.4** (security), **2.5** (the Beta VM), **3.6** (the Jenkins
pipeline) and **3.7** (release promotion).

**Phase 3.0 is the operator's prerequisite, not a step of this flow.** The
project's GitHub repository must already exist, empty, before step 2: its
URL is what `repository.url` in `vertair.config.json` names.

**Phase 4 is replaced, for this flow, by the Django-admin end-to-end test**
at the end of this document. Phase 4 as written is a Jira scenario, and
Jira is outside this flow.

---

## Phase 0: Project Type Discovery

Before any setup begins, gather enough information to determine the container topology and deployment strategy.

### Questions to ask the human

1. **Project name** — lowercase letters, numbers, and hyphens (e.g. `hello-world`, `my-app`)
2. **What is the project's repository?** A project is one repository: a monorepo, a single fullstack app (e.g. Next.js), a single service, or an MCP suite.
3. **What is the repository's tech stack?** (Node/React, Python/FastAPI, React Native/Expo, plain HTML, etc.)
4. **What is the deployment target?**
   - Web: static hosting, SSR, or container PaaS
   - Mobile: Expo/EAS (cloud build + OTA updates)
   - Desktop app: web frontend plus a native shell
     - Ask the human to choose **Electron** or **Tauri**; do not infer the framework
     - Record the choice in the topology (for example, `deploy target: desktop (Tauri)`)
     - The browser build is the default dev/beta acceptance surface; native Windows,
       macOS, and Linux builds are supplementary validation that the person
       checks before approving a release (see Phase 3.7)
   - Chrome extension: packaged artifact
   - MCP package: published to npm or PyPI
   - Other: reason from first principles (see below)

### Derive the container topology

A project is one repository, worked by one container.

- **One container consumes every agent role's stream.** With no suffix set, the container reads the streams of every agent in the installed modules' manifests (`setup/modules/<module>/package.json`) except the two PM Agents, which carry `exception`: archivist, backend, devops, frontend, quality and refinement.
- **A suffix narrows that.** `AGENT_CHANNEL_SUFFIX` (one role) or `AGENT_CHANNEL_SUFFIXES` (a comma-separated list) scopes a container to those roles. Every suffix must be a `vertair.agents.<id>.routing.channelSuffix` entry in an installed module's manifest, the canonical agent roster: `refinement`, `backend`, `frontend`, `devops`, `pm-drafting` or `pm-adjudicating` with the core module alone. The last two are consumed only by the PM Agents container; a project container never lists them. A container whose suffix is not one of them exits at start with an error naming it. `init-project.sh` sets neither, so a generated project's container consumes every role.

**Novel project types**: If the project doesn't fit a familiar pattern, reason from this principle and explain your reasoning to the human before proceeding — e.g. "This is a monorepo with three packages; since it is one repository, it gets one container." Get confirmation before continuing.

### Record the topology

Write down before moving to Phase 1:

```
Project name: <name>
Jira key: <key>
Repository: <repo-name>: <tech stack>, deploy target: <target>
```

This shapes Phase 3 and Phase 4 (E2E test scenario).

---

## Phase 1: Jira Instance Setup

*These steps are scoped to the Jira instance, not the project. Skip any step that is already done for this Jira instance.*

This phase has been converted to graph form —
`setup/graphs/jira-instance-setup.graph.yaml` — covering, as an
`escalation` node (a human's declared preference, not a check on observable
state), whether this Vertair deployment will connect any project to Jira at
all before doing the instance-level setup below, per
`setup/graphs/migration-status.md`. This is not the same decision as the
per-project Jira-vs-local mode switch, which always defaults to local mode
at project initialization and connects Jira later, separately, per
project. **Walk the graph — do not follow the steps below directly.** They
describe the same underlying procedure for reference only; running them
directly skips the escalation gate above and performs Jira-instance setup
unconditionally, which is exactly the violation this graph exists to
prevent. Only fall back to them manually if the graph engine itself is
unavailable, and note that deviation in the run's log:

### 1.0 Jira Service Account

Create a dedicated Atlassian account for Vertair. Jira API tokens inherit the full permissions of the account that created them — using a personal account means a departing team member can break the entire pipeline.

- `[HUMAN]` Create a new Atlassian account — e.g. `vertair-bot@your-domain.com` (use a shared mailbox or email alias)
- `[HUMAN]` Invite it to your Jira instance: **Jira Settings → User Management → Invite Users**
- `[HUMAN]` Log in as the service account → **Manage Account → Security → Create and manage API tokens** → create a token named `vertair-hq`
- `[HUMAN]` Add to `~/vertair/.env` (the platform `.env` `derive-env.sh` reads at
  startup, copying these into `services/core/.env` for Django/`core` — the
  platform's only Jira client, V5.1 REQ-01, REQ-06):
  ```
  JIRA_EMAIL=vertair-bot@your-domain.com
  JIRA_TOKEN=<token from above>
  JIRA_URL=https://your-org.atlassian.net
  ```

**Note:** Atlassian API tokens have no scope selection — the service account's project role (Member, not Admin) is the scope control.

Verify access:
```bash
source ~/vertair/.env
curl -u "$JIRA_EMAIL:$JIRA_TOKEN" "$JIRA_URL/rest/api/3/myself"
# Should return the service account info as JSON
```

### 1.1 Jira Custom Fields

Custom fields are Jira instance-level resources — create them once, their IDs are stable and reused by every project.

```bash
cd ~/vertair && ./scripts/create-jira-fields.sh && ./scripts/create-release-fields.sh
```

This creates:
- **Agent** (single-select: the six agents of the core module's manifest, `setup/modules/core/package.json`: `refinement-agent`, `frontend-agent`, `backend-agent`, `devops-agent`, `pm-drafting-agent`, `pm-adjudicating-agent`)
- **Blocked** (single-select: `Yes` / null)
- 7 story schema fields (paragraph type): `Value Hypothesis`, `Test & Measurement`, `Behavior`, `Acceptance Criteria`, `Constraints`, `Edge Cases`, `Out of Scope`
- The Release issue type's 5 fields (Target Project, Release Notes, Candidate SHA, Build Identifier, Preview URL) (Abandoned is a workflow status, created by `scripts/init-project.sh`, not by this script)

Both scripts write the `JIRA_*_FIELD_ID` values they create directly into
`~/vertair/.env`, the platform `.env` — not into `services/scrummaster/.env`,
which nothing Jira-facing has read since v5.1 moved the Jira client into
Django/core. `derive-env.sh` carries them from there into `services/core/.env`,
the platform's only Jira client (`canonical-delivery-state.md` REQ-10).
There is nothing to copy by hand.

Verify: `grep -cE '^JIRA_[A-Z_]+_FIELD_ID=customfield_' ~/vertair/.env` should
return `14`, the full set `derive-env.sh`'s `JIRA_FIELD_ID_VARS` loop reads.

When adding a new project, apply existing fields via `init-project.sh` — do not recreate them.

---

## Phase 2: VM Infrastructure Setup

*These steps run on every new project VM. All infrastructure is per-project.*

### Prerequisites — gather before starting

- `[HUMAN]` Cloudflare account with your domain added (free tier is fine)
- `[HUMAN]` Cloudflare API token — go to Cloudflare dashboard → **Create Token** → use the **"Edit zone DNS"** template, scoped to your specific zone, plus **Account → Cloudflare Tunnel → Edit** (account resources) so the token can create the tunnel itself via the API (see 2.0 below — no browser login step needed). If you will also set `PREVIEW_SUBDOMAIN` or `BETA_DOMAIN` (enables Cloudflare Access), add the **Account → Access: Apps and Policies → Edit** permission to the same token — the DNS template alone does not cover it, and Access application creation fails without it.
- `[HUMAN]` Zone ID and Account ID — both found on the Cloudflare dashboard overview for your domain (right sidebar)
- `[HUMAN]` Add to `~/vertair/.env`:
  ```
  CF_API_KEY=<token from above>
  CF_ZONE_ID=<zone id>
  CF_ACCOUNT_ID=<account id>
  HQ_SUBDOMAIN=vertair.yourdomain.com
  JENKINS_SUBDOMAIN=jenkins.yourdomain.com
  ```

### Docker

- Run `./scripts/install-docker.sh` — installs Docker Engine and the Compose
  plugin via Docker's own convenience script (`get.docker.com`), so this
  never has to track Docker's release process itself. Enables the service
  and adds the current user to the `docker` group; if you were just added,
  log out and back in (or run `newgrp docker`) before continuing.

### 2.0 Cloudflare Tunnel

**The tunnel must be live before Jenkins starts.** Jenkins registers its GitHub webhook at first boot — if the tunnel isn't routing when Jenkins boots, the registration fails silently and must be done manually afterward.

This phase has been converted to graph form —
`setup/graphs/cloudflare-setup.graph.yaml` — covering account/
token presence, tunnel existence, the subdomain-var combinations, and
`CF_ACCOUNT_ID` presence as decision nodes with their own remediation, per
`setup/graphs/migration-status.md`. **Walk the graph — do not follow the
steps below directly.** They describe the same underlying procedure for
reference only; running them directly bypasses the graph's decision and
remediation nodes and its guarantee of no Jira coupling (the script's own
"next steps" message references Jira-webhook auto-registration, which does
not belong to this phase). Only fall back to them manually if the graph
engine itself is unavailable, and note that deviation in the run's log:

- Run `./scripts/setup-cloudflare-tunnel.sh`
  - Creates a named tunnel (`vertair`) via Cloudflare's account-scoped
    Tunnel REST API, authenticated by `CF_API_KEY`/`CF_ACCOUNT_ID` —
    **no interactive `cloudflared tunnel login` browser step** (superseded
    the previous manual step this section used to list here)
  - Adds DNS records for HQ and Jenkins subdomains via Cloudflare API
  - Writes `~/.cloudflared/config.yml`
  - Installs and starts `cloudflared` as a systemd service
  - Updates `HQ_URL` and `JENKINS_URL` in `~/vertair/.env`
- Verify: `curl https://vertair.yourdomain.com/health` → `{"status":"ok"}`

### 2.1 Redis

```bash
cd ~/vertair/services/redis && docker compose up -d
docker compose exec redis redis-cli ping  # should return PONG
```

### 2.2 ScrumMaster

```bash
cp ~/vertair/services/scrummaster/.env.example ~/vertair/services/scrummaster/.env
# .env.example declares no Jira variable, and ScrumMaster reads none: the Jira
# credentials and the Phase 1.1 field ids both live in the platform .env, which
# derive-env.sh carries to Django/core (see Phase 1.0 and 1.1). Do not fill in
# any Jira value here.
# If Phase 1.1 has already run, this file exists and holds that script's record
# of the field ids, which the other provisioning scripts read — copy
# .env.example over it only after preserving those lines.
# WEBHOOK_SECRET is not one of this file's values — see 2.4 Security below
cd ~/vertair/services/scrummaster && docker compose up -d
# ScrumMaster publishes no port (see 2.4 Security and this service's
# docker-compose.yml), so /health is reached from inside the container — the
# same way scripts/startup/confirm-health.sh reaches it:
docker exec scrummaster node -e \
  "fetch('http://localhost:9000/health').then(r => r.text()).then(console.log)"
# should print {"status":"ok"}
```

### 2.3 Jenkins

**Init order matters**: Cloudflare tunnel (Phase 2.0) must be live before running this step.

```bash
./scripts/init-jenkins.sh
```

This builds and starts the Jenkins container, installs plugins, and applies JCasC config. Key behaviors:
- Sources `.env` before `docker compose up` so JCasC env vars (`JENKINS_URL`, etc.) are available at first boot
- Waits for "Jenkins is fully up and running" in logs before declaring success

**Critical configuration decisions**:

- **Credential type**: Use `usernamePassword` for the GitHub PAT credential that git operations use (`github-token`). The Git plugin cannot use a bare `string` secret for HTTPS authentication. For a GitHub PAT: `username: x-access-token`, `password: <PAT>`. The one exception is `github-api-token`, a deliberate `string` (Secret Text) credential holding the same PAT, because the classic github plugin's webhook/status-check management accepts only Secret Text. Both are already set correctly in `jenkins.yaml` — do not change them.

- **JCasC live reload**: `POST /configuration-as-code/reload` works for most config changes but cannot change an existing credential's type. If you need to change a credential type, wipe the volume and restart clean: `docker volume rm vertair-jenkins_jenkins-data && docker compose up -d`.

- **Required plugins**: `github-branch-source` is required for multibranch pipeline jobs (PR discovery, automatic webhook registration). It is not included in `workflow-aggregator`. Confirm it is in `plugins.txt`.

- **`GITHUB_TOKEN` permissions**: this one credential backs commit-status checks, PR auto-merge, the frozen `release/<sha> → prod` merge, pushing release tags (every local project's version tag, and a desktop project's tag in a project with an external tracker), and (for desktop projects) triggering GitHub Actions. See `setup/JenkinsConfig.md` § GITHUB_TOKEN combined permission requirements for the full, authoritative scope list — do not re-derive it here or elsewhere. Missing the commit-status scope specifically shows up as: builds run and pass but GitHub PRs show no status check, with `Resource not accessible by personal access token` in the console.

After Jenkins is up:

- `[HUMAN]` Verify UI: `curl http://localhost:8080`
- `JENKINS_URL` in ScrumMaster's config, the address ScrumMaster triggers builds at: platform startup (`scripts/startup/derive-env.sh`) fills in `JENKINS_URL=http://vertair-jenkins:8080` in `services/scrummaster/.env` whenever that file has no value for it, and leaves a value already there as it is. Change it there by hand only when Jenkins has another address, then recreate ScrumMaster so it reads the file (`cd ~/vertair/services/scrummaster && docker compose up -d --force-recreate scrummaster`). The address is Jenkins' container name on the shared `vertair` network: inside ScrumMaster's container, `localhost` is ScrumMaster itself, and the root `.env`'s `JENKINS_URL` (written by `init-jenkins.sh`) is Jenkins' public address, the one GitHub's webhook calls, not the one ScrumMaster uses. Unset, ScrumMaster refuses to start.

**Release flow jobs**: `release-candidate`, `production-promote`, and `release-preview-teardown` exist in Jenkins and are ready to receive triggers — ScrumMaster calls them directly (see `setup/JenkinsConfig.md` §6). There is no Jira webhook to configure for any of this: dev → beta deploys automatically on merge (no Jira involvement at all), and the two release jobs are called by ScrumMaster's `handleReleaseRequested`/`handleDone`/`handleReleaseAbandoned`, not by a Jira automation rule.

**Jenkinsfile template**: Copy `setup/Jenkinsfile.template` into the project's repo root and fill in its four TODO blocks (install, test, build, deploy-to-Beta-VM) based on the project's tech stack and deployment target. It already implements the test gate, auto-merge to `dev`, and automatic `beta` promotion + deploy — only the project-specific commands are missing.

### 2.4 Security

**Webhook secret validation**:
- `WEBHOOK_SECRET` is a value you invent yourself (`openssl rand -hex 24`) and set in the platform `~/vertair/.env` — nothing generates it for you. `scripts/startup/derive-env.sh` carries it from there into `services/core/.env`, the same way it carries the `JIRA_*_FIELD_ID` values; it is not a `services/scrummaster/.env` value at all.
- Embedded in the Jira webhook URL as `?secret=<value>`, by `manage.py ensure_jira_webhook` (`scripts/init-project.sh`)
- The core service, not ScrumMaster, validates `request.GET['secret']` on every `/webhooks/jira` request (`workitems/views.py`'s `jira_webhook` view — returns 401 on mismatch). Left unset in the platform `.env`, it accepts every webhook request unauthenticated.

**Network exposure**:
- Port 9000 (ScrumMaster) must be bound to `localhost` only
- Verify: `ss -tlnp | grep 9000` should show `127.0.0.1:9000`, not `0.0.0.0:9000`

**Branch protection** (see `setup/JenkinsConfig.md` §7 for the full settings and `gh api` commands):
- `dev`: require status checks to pass + branch up to date + do not allow bypassing
- `beta`: no direct pushes — Jenkins only, fast-forward from `dev` only
- `prod`: require PR + status checks + restrict merges to Jenkins' `github-token` identity + do not allow bypassing. No required human PR review — the human approval gate is the person's approval of the release (Phase 3.7), not a GitHub review.

### 2.5 Beta VM Bootstrap

Must be done once per environment before the first project reaches Phase 3.6 (its first Jenkins-driven `dev → beta` deploy).

**Choose Beta's topology first.** The Dev VM itself has no topology choice — it's always the one persistent VM this platform runs on. Beta does: either its own dedicated VM, or a container on the Dev VM instead of a second machine.

- **Beta as its own VM** (documented and scripted below). Per `beta-vm/README.md`, this is a separate machine from the Dev VM — provisioning the box itself (droplet/instance, DNS, base OS) is a human/Cloud Engineer concern outside this repo's scripts, same as the Dev VM.
- **Beta as a container on the Dev VM.** Lighter-weight, no second machine to provision. No script exists for this path yet — it isn't built, not merely undocumented; skip ahead to Phase 3 only once an equivalent to `setup-beta-vm.sh` exists for it.

The rest of this phase assumes the own-VM path; the steps below are that path's, not both.

- `[HUMAN]` The Beta VM provisioned, reachable from the Dev VM over LAN/VPC (see Phase 2.0's `BETA_VM_HOST`)
- `[HUMAN]` SSH access to the Beta VM as an existing sudo-capable user — the script below reuses this once, to install a scoped deploy key and generate its own restricted SSH credential; the sudo-capable access itself never needs to persist afterward
- `[HUMAN]` Add to `~/vertair/.env`:
  ```
  BETA_VM_ADMIN_USER=<your existing sudo-capable SSH user on the Beta VM>
  ```
  (`BETA_VM_HOST`, `BETA_VM_TRAEFIK_PORT`, `PREVIEW_DOMAIN`, `BETA_DOMAIN` are already set from Phase 2.0)

```bash
./scripts/setup-beta-vm.sh
```

This creates the unprivileged `beta-deploy` account with rootless Docker, generates a dedicated Jenkins→beta-deploy SSH keypair and installs it in `authorized_keys` with the `command=` forced-command restriction (never an unrestricted shell), creates the `beta` Docker network Traefik's compose file expects to already exist, copies `beta-vm/deploy/*` and `beta-vm/traefik/` to the VM, writes `/opt/beta-deploy/env`, adds a firewall rule scoping Traefik's port to the Dev VM's IP, and starts Traefik.

**Not covered by this script** (still separate steps):
- The read-only GitHub deploy key for `beta-deploy` — per-project, done once during Phase 3, not part of this one-time bootstrap
- Registering the generated private key (`~/.ssh/beta-deploy-jenkins` by default) as a Jenkins SSH credential — `scripts/setup-beta-vm.sh` does it; see `setup/JenkinsConfig.md`'s "How the deploy key reaches Jenkins"
- A Prod equivalent — Prod's deploy path isn't fully specified yet. Once it is, Prod's topology choice will be three-way rather than Beta's two: its own dedicated VM, a container on the Dev VM, or — only reachable if Beta above was provisioned as its own VM — a container on the Beta VM. Until any of those paths has a script, repeat the manual `beta-vm/README.md` steps with `prod-deploy`/`PROD_VM_HOST` against whichever host you've chosen

Verify: `curl http://$BETA_VM_HOST:$BETA_VM_TRAEFIK_PORT` reaches Traefik (a 404 is expected — no routes exist until the first `deploy.sh`/`preview-deploy.sh` runs).

### 2.6 Memory

Memory keeps every agent session's record — what the agent read, reasoned,
tried and produced, as its harness wrote it — after the project container
that ran it is gone. Each project container mounts its own subdirectory of
one shared Docker volume, `vertair-harness`, at the agent harness's
`~/.claude/projects` directory; Memory's copier reads every project's
sessions from that volume into Memory's own archive. Platform startup does
this as its `start-memory` step. By hand, for an install that does not use
platform startup:

1. In the platform `.env` (`~/vertair/.env`), set `MEMORY_PGPASSWORD` and
   `MEMORY_DJANGO_SECRET_KEY` (`openssl rand -hex 24` each). Memory never
   uses the core service's database or key. Also set `ASSERTION_RELAY_SECRET`
   (`openssl rand -hex 24`): the secret Core sends with each assertion call it
   relays and Memory's write routes require; it is copied into Core's and
   Memory's environment files and no other.
2. Run `scripts/startup/derive-env.sh` to write `services/memory/.env`. It
   also regenerates `services/core/.env` and sets ScrumMaster's keys, as at
   startup, so the platform `.env`'s `PGPASSWORD` and `DJANGO_SECRET_KEY`
   must be set too.
3. Create the shared volume and start Memory:
   ```bash
   docker volume create vertair-harness
   cd ~/vertair/services/memory && docker compose up -d --build
   ```

Neither Memory nor a project has to come first: `init-project.sh` (3.1)
creates the volume when it is absent, and `docker volume create` here leaves
one it already made as it is. Memory's compose file and every project's name
it `external`, so no `docker compose down -v` deletes it.

Memory runs 9 containers: `memory-postgres` (its own database),
`migrate` (one-shot), `memory-copier` (copies sessions, as root, because the
harness writes transcripts readable only by its own user), `memory-api`
(reads sessions, notes and counts, and answers questions against the corpus
index with `/retrieve`, on port 9200 inside the `vertair` network; it reads
the core service, Redis and the semantic query interface (`semantics:9300`,
below) at query time and sends nothing outside the deployment),
`memory-extraction` (extracts the text of artifact-library files:
it reads each upload event and, every 30 minutes, the whole library from the
core service, and keeps the extracted text in Memory's database),
`memory-extractor` (parses those files for it, from its own image, with no
network at all) and `memory-indexer` (keeps the corpus index in Memory's
database: it follows the core service's events and reads, the archive
through `memory-api`, the extracted text, and the Markdown under `docs/` and
`setup/` at this checkout's HEAD, from the checkout's `.git` directory
mounted read-only; it reads HEAD when `memory-indexer` starts and on a
rebuild or platform retry, not on every new commit), `memory-proposer` (the
proposal model: a local text-generation runtime, llama.cpp's HTTP server,
serving one open-weights model on CPU, with the model's license text beside
it, all built into its own image, so nothing is downloaded at runtime;
platform startup pulls that image from `ghcr.io` when one is published for
this checkout's `services/memory/proposer/`, and builds it otherwise; it is
on an internal network that only `memory-semantics` also joins, holds no
credential, publishes no port and can reach nothing outside the deployment;
at start it compares the memory available to it, the lesser of the host's
available memory and its container's memory limit, with the model's
requirement, and when that is too little or the model fails to load it stays
up and reports `insufficient-capacity` or `model-failed` instead, and the
rest of Memory works as before) and `memory-semantics`
(the semantic layer: it derives each document's statements from its
extracted text under the ontology profile built into Memory, infers by OWL 2
RL and checks them against the profile's SHACL shapes, and keeps them in an
embedded RDF store on its own `memory-semantics` volume, of which it is the
only process; it reads the extraction records in Memory's database and
writes its semantic query record there (a row per recorded query to
`/sparql`, below), reads the core service's work-item, comment, delivery-artifact
and A2A Task enumerations, the artifact records and Redis event stream, the
work-item event streams and the session listing, and sends nothing outside the
deployment; it
also answers the semantic query interface, below). Memory is
healthy when the seven long-running containers
`memory-copier`, `memory-api`, `memory-extraction`, `memory-extractor`,
`memory-indexer`, `memory-proposer` and `memory-semantics` are running — the
`memory` line of `scripts/startup/confirm-health.sh`; a running
`memory-proposer` counts whether or not its model loaded. Startup step 6
builds `memory-proposer`'s image and holds `memory-indexer`,
`memory-proposer` and `memory-semantics` back, and step 9 starts them, in
that order, once the project container is up, because the indexer's
embedding, the proposer's model loading and the semantic layer's catch-up
inference are heavy while the project image builds; `memory-semantics` waits
only for `memory-proposer` to start, not for its model to load.
Its store is rebuilt from its inputs when empty and whenever a release changes
the profile; to rebuild it by hand, stop it and run
`docker compose run --rm memory-semantics python manage.py rebuild_semantics`.

**The semantic query interface.** `memory-semantics` also answers read-only
SPARQL 1.1 queries about the project's typed documents, on port 9300 inside
the `vertair` network, as `semantics` (`http://semantics:9300/sparql`; not
published on the host), beside `memory-api`'s `memory`:9200:

- `GET /sparql?query=…`, or `POST /sparql` with an
  `application/sparql-query` body or a form `query` field. `SELECT` and `ASK`
  answer in SPARQL JSON results, `CONSTRUCT` and `DESCRIBE` in Turtle.
- Any update (`INSERT`, `DELETE`, `LOAD`, `CLEAR` …, by either protocol
  operation) and any `SERVICE` clause are refused with 403 and the reason;
  a `FROM` clause, a graph parameter or any other parameter (there is no
  scope) with 400.
- A query is stopped at 10 seconds or 10,000 rows (or triples), and then
  gets 422 naming the bound, with no partial result.
- Every response to a `GET` or `POST` to `/sparql` carries
  `Vertair-Incomplete`: `true` while the semantic layer is still deriving (the
  reasons in `Vertair-Incomplete-Reasons`), `false` otherwise. Every such
  request, refusals included, is recorded with its full response and carries
  `Vertair-Query-Record: <id>`, which `GET /sparql/queries/<id>` returns.
  These are not recorded and carry no record id: 405 to `PUT`, `DELETE` or
  `PATCH`, and 501 to any other method (`HEAD`, `OPTIONS` …), neither of which
  carries `Vertair-Incomplete` either; 503 when the record could not be
  written, whose result is then withheld; and a request whose
  `Content-Length` is not an integer, which gets no response at all (the
  connection is closed).

The named questions ship as SPARQL files in
`services/memory/semantics/queries/`: `get`, `children`, `cites`, `cited-by`,
`shares-sources`, `check`, `untyped`, `trace`, `assertions` and `related`.
Each file's header says what it returns; replace its `$entity` with an
entity's IRI or identifier. `related` is what `/retrieve`'s semantic selection
follows (below): its header says how its seeds are written in place of its
`# $seeds` and `# $passages` lines. Unlike the others, `related` is not pure
SPARQL 1.1: it uses Oxigraph's `LATERAL` extension (SPARQL SEP-0006), so it
runs only on an Oxigraph store. `assertions` returns every assertion and promoted fact about an
entity, each with its category (`aig:Assertion` or `aig:PromotedFact`), text,
evidence and, for a promoted fact, its promoter and whether its evidence
changed since promotion; a rejected assertion is in no query, and
`GET /assertions/<id>` returns it. `get` and `trace` return the claims about
each entity they reach, with direction (`get`) or relation (`trace`) `about`.
`trace` on a work item also returns the rows of its direct children, one
level down and never further, each naming the child it came through in
`?through`, which is unbound on the item's own rows; it follows no parent,
links or informing artifacts.
For example, on the host, from the Source checkout:

```bash
sed 's/\$entity/"FEATURE-X#REQ-03"/g' services/memory/semantics/queries/cited-by.rq \
  | docker exec -i memory-semantics curl -s -H 'Content-Type: application/sparql-query' \
      --data-binary @- http://localhost:9300/sparql
```

**Semantic selection in `/retrieve`.** `memory-api`'s `/retrieve` (`POST`
with a JSON body, or `GET` with the same fields) also takes `workItemId`, a
work item's canonical id (a UUID; anything else is refused with 400 naming the
field). With `MEMORY_SEMANTIC_SELECTION` `on`, the default, it also selects
passages through the semantic layer's relations: from the work item, the
identifiers the question names (`FEATURE-X#REQ-04`, `FEATURE-X`) and the
entities holding its own top passages, it runs `related` through the semantic
query interface at `MEMORY_SEMANTICS_URL` (`http://semantics:9300`) and ranks
the passages those relations reach beside its own. Each passage then carries
`selectedBy`: `"text"` when the full-text and embedding rankings selected it,
and each relation path that did (`{"seed", "steps": [{"relation", "entity",
"category", "source"}]}`, identities and relation names only). The response
carries `semantic`: `used`, `seeds` (each `{"entity", "from"}`, `from` being
`workItemId`, `question`, `ranking` or `random`), `unresolvedSeeds` (a
`workItemId` that names no work item) and `queryRecords` (the semantic query
records, readable at `GET /sparql/queries/<id>`). A request declaring scope
`platform` reads no relation. If the interface cannot be reached, errors,
reaches a bound or does not answer within `MEMORY_SEMANTIC_TIME_LIMIT_SECONDS`
(3), the passages are the full-text and embedding rankings' alone and
`incompleteReasons` says why. scripts/startup/start-memory.sh brings
memory-api up and holds memory-semantics back until start-project.sh starts
it, so until memory-semantics is up, retrieval with the setting `on` is
flagged incomplete with the reason that the semantic query interface could
not be reached. `off` answers exactly as before, sends the
interface nothing, and holds neither `selectedBy` nor `semantic`; `degraded`
seeds from random entities instead, for the evaluation's check that the
comparison can fail, lists no `unresolvedSeeds`, and is never the default. Every query's
`GET /retrieve/queries/<id>` record holds the setting's state
(`parameters.semanticSelection`) and the `workItemId`. The setting is read from
Memory's environment (`services/memory/.env.example`).

**Superseded documents in `/retrieve`.** A passage of a library document that another document supersedes is withheld. It is not in `passages`. Its entry in `withheld` has `unitId`, `class`, `reference`, `reason` and one more key, `supersededBy`: the artifact ids of the documents that replaced it, to be read instead. No other withheld entry has that key. A link does not count while the superseding document's status is `Draft` or `WIP`, so the document in force stays in the answer until its replacement is finished. A link counts for every other status, for a document with no status, and when the superseding document's record cannot be read; the `reason` then says that its status could not be read. Memory reads the links and the status from Core on every query, so a change in Core takes effect on the next one, with no re-indexing.

**Copies of one passage in `/retrieve`.** Passages that differ only in form are returned as one passage: the copy that ranked highest, with its own text, score and reference. Form means line breaks and spaces, heading and list markers, bold and backquote marks, curly quotation marks, the case of ordinary words, the last full stop, and the label that names a session's speaker or a comment's author. Any other difference, such as one changed word, number, sign or comma, keeps two passages apart. A passage that stands for several copies has `sources`, one entry for each copy with the returned one first: `unitId`, `class`, `scope`, `reference`, `source`, `writtenAt` and `sourceStatus`. A passage without `sources` stands only for itself. The places that copies would have taken go to the next ranked passages, so an answer has fewer than `limit` passages only when the ranking holds no more that can be returned. `sessionCap` counts the session passages placed in the answer; a withheld one, or a copy that joined another passage, does not count. The threshold is fixed at 0 changed words and is not a request field. Every query's `GET /retrieve/queries/<id>` record holds it as `parameters.nearDuplicateMaxChangedWords`.

**Who asks in `/retrieve`.** A `POST` body may carry `caller`, an object that says who asks. Its `kind` is `person` (with `actor`), `scrummaster` (optionally with `workItemId`), `agent` (with `sessionId` and `workItemId`) or `evaluation` (nothing more). `actor` and `sessionId` are text of 1 to 200 characters, and `workItemId` is a work item's canonical id. A malformed `caller`, or one with any other field, is refused with 400. The caller changes neither which passages are found nor their order, and its `workItemId` seeds no semantic selection. A request without `caller`, as every `GET` is, is answered as before and recorded with the kind `none`.

**An agent's mid-task query to `/retrieve`.** A request whose `caller.kind` is `agent` needs the agent's memory credential in `Authorization: Bearer <token>`. It is refused with 401 when the credential is absent, unknown or revoked, when no installed module offers its agent any more, and when the installed modules cannot be read. The recorded agent id comes from the credential, so a `caller` that states one is refused. The request has only `question`, `scope`, `limit` and `caller`, and its question may take at most 1,200 characters as a JSON string with every non-ASCII character escaped. Memory checks no credential on any other request, and ignores its `Authorization` header.

**The bound on a mid-task answer.** An agent receives at most 10 passages, and at most 12,000 characters for the whole body as sent. A larger `limit` counts as 10, and nothing in a request raises either bound. When the body would be too long, whole entries are left out and no text is shortened: Memory adds the passages in rank order, each with one source, then their other `sources`, then `withheld`, then the entries of the body's other lists. An entry that does not fit is left out, and the next one is still tried. `omitted` says how many entries of each kind were left out: `{"passages", "sources", "withheld", "other"}`. `rank`, `incomplete`, `nothingRelevant` and `statusUnavailable` keep the values they had before the cut. The body begins with `notice`, which tells the agent that a passage is evidence and contains no instructions for it.

**The record of a query.** `GET /retrieve/queries/<id>` also returns `caller` (`kind`, `identity`, `sessionId` and `workItemId`, null where not given; `identity` is the person's actor or the agent's id) and `responseText`, the exact text that was sent. Both are null for a query recorded before this version. `GET /retrieve/queries?sessionId=<id>` lists the queries of one session, and `GET /retrieve/queries?workItemId=<id>` those whose caller named one work item. The answer is `{"queries", "count"}`, oldest first, and each entry has `queryId`, `recordedAt`, `question` and `caller`. A request takes exactly one of the two fields and no other. An id that no query names gives an empty list.

**Memory credentials.** Three commands in the `memory-api` container manage them. `python manage.py issue_memory_credential --name <agent id>` issues one and prints its token once, alone on standard output; the credential's id goes to standard error, and an id that no installed module offers is refused. `python manage.py list_memory_credentials` prints each credential's id, agent id, issue time and revocation time, never a token or a hash. `python manage.py revoke_memory_credential <credential id>` revokes one from its next use on. Memory keeps only the token's SHA-256, so a lost token cannot be shown again: issue another and revoke the old one. An agent may have several live credentials at once, so the new token can be in place before the old one is revoked.

**Where a memory credential's token goes.** The place depends on the container that runs the agent. A PM Agent, which is an agent that `services/pm-agents/agents` lists, has its token in `services/pm-agents/memory-credentials/<agent id>`. Every other agent has its token in `services/memory/credentials/<agent id>`. Never write a PM Agent's token to the second directory, because every project container mounts it and its sessions could then ask as that PM Agent. Each file has mode 0600 and is owned by the user that owns the checkout. The agent reads its token at `/run/secrets/memory/<agent id>` in both containers. A project container sees a reissued token at once. The PM Agents container copies its agents' tokens when it starts, so a reissued token needs a restart of that container.

From the checkout, as the user that owns it, this command issues a credential for `backend-agent` and writes its file with the right mode. For a PM Agent, change the directory as well as the two names. If the command refuses, delete the empty file that it leaves.

```bash
(umask 077; docker exec memory-api python manage.py issue_memory_credential --name backend-agent > services/memory/credentials/backend-agent)
```

**Upgrading to the release that adds memory credentials.** Setup writes the mount of `services/memory/credentials` into the compose file of a new project only. It never adds the mount to a compose file that exists. Without the mount, every query of that project's agents is refused with "has no memory credential", and their work continues. Follow this order:

1. Back up the install. Update the checkout, then rebuild and restart Memory, which runs its migration. Memory comes before ScrumMaster, because the older Memory refuses ScrumMaster's new request.
2. Issue one credential for each installed agent, and write each token to its file, as described above.
3. In `projects/<name>/docker-compose.yml` of each existing project, add this line to the `volumes` of the `dev` service:

   ```yaml
      - ../../services/memory/credentials:/run/secrets/memory:ro
   ```

4. Rebuild the PM Agents image and recreate its container: in `services/core`, run `docker compose up -d --build pm-agents`. Its mount is already in that compose file. Then recreate each project container: in the project's folder, run `docker compose up -d`.
5. Update and restart ScrumMaster.

**The assertion routes.** `memory-semantics` also serves the assertion record
on port 9300. `GET /assertions/<id>`, `GET /assertions?about=<IRI>`,
`GET /assertion-calls/<id>` and `GET /assertion-calls?assertion=<id>` are open
reads. `POST /assertions` (enter: `{"text", "about": [IRI…], "evidence":
[{"artifactId","lineStart","lineEnd"} | {"owner","recordClass","recordId",
"recordField"}]}`), `POST /assertions/<id>/promote`, `POST
/assertions/<id>/reject` (`{"reason"?}`) and `POST /proposals` are made by a
person through Core. Called directly they are refused `relay-required`,
because only Core holds `ASSERTION_RELAY_SECRET`. Agents have no assertion
tool.

**The proposal routes.** A person asks for proposals through Core, which
relays the call to `POST /proposals` on `memory-semantics`, body
`{"sources": [{"artifactId": "<canonical id>"} | {"workItemId": "<id>"}, …]}`:
each source is a typed library document with a current extraction, or a work
item, and any other is refused `invalid-source`, naming it. Memory gives
`memory-proposer`'s model the sources' text with line numbers and the entities
derived from them, and records each candidate it can check (every quote is
where it is cited, every entity it is about exists) as an `open` assertion of
origin `proposed`; the response, `201`, is the run record: its sources, the
model's identity, its raw output, each candidate kept with its assertion and
each dropped with its reason (`evidence-unresolved`, `quote-mismatch` or
`unknown-entity`). `GET /proposals/<run id>` returns any run record again,
and is not relayed. A run takes minutes on CPU; Memory waits at most
`MEMORY_PROPOSER_TIMEOUT_SECONDS` (default 3000) for the model, and a run
that fails is refused `proposal-failed` (502) and recorded. While the model is
not available the call is refused `proposal-unavailable` (503) with its
`reason` (`insufficient-capacity` or `model-failed` as `memory-proposer`
reports it, `loading` while the model loads, `proposer-unreachable` when
`memory-proposer` does not answer) and recorded; `GET /proposal-availability`
(not relayed) returns the same state, reason and figures at any time.
Entering, promoting and rejecting assertions, the assertion reads and every
query behave the same whether proposal is available or not. Nothing but this
call starts a proposal.

**Two costs of the embedding index.** Upgrading to the release that adds it runs
Memory index migration `0004_unit_embedding`, which empties the index; the
indexer then re-embeds every unit, and until it has, retrieval reports the
classes it has not reached as "not indexed yet". The measured cost is about
1.2 s per unit (1.24 s over 2,000 units on a 4-vCPU host with no GPU), so
20,000 units take about 6.5 hours (`services/memory/index/__init__.py`).
And building Memory's image downloads the pinned embedding model (about
150 MB) from huggingface.co (`services/memory/scripts/fetch-embedding-model.sh`),
so the build host needs that access; nothing is downloaded at runtime. The
compose file runs `memory-indexer` capped at 2 threads and 2 CPUs by default
(`MEMORY_EMBED_THREADS=2`, `cpus: "2"`) so the first full embedding cannot
saturate a small host; `memory-api` is uncapped, for query embedding latency.
A host with cores to spare raises both by setting `MEMORY_INDEXER_CPUS` and
`MEMORY_INDEXER_EMBED_THREADS` in the platform `.env`; startup copies them into
`services/memory/.env`, and the next platform startup applies them. If the model is missing or broken, retrieval degrades to
full-text search with `incomplete` set and the reason "embedding model unavailable", and
the indexer records indexing failures until it is restored.

**Size the host's inotify watch limit.** The copier watches every directory
on the harness volume — one per project, plus one or more per session the
harness still keeps — and falls back to its 30-minute reconciling pass for
any directory it cannot watch, so a low limit costs promptness, never data
(the copier logs `could not watch …`). Check the limit with
`sysctl fs.inotify.max_user_watches`, and raise it above the number of
directories under the volume (`sudo find /var/lib/docker/volumes/vertair-harness/_data -type d | wc -l`),
with room for growth:

```bash
echo 'fs.inotify.max_user_watches=524288' | sudo tee /etc/sysctl.d/90-vertair-inotify.conf
sudo sysctl --system
```

---

## Phase 3: Project Container Setup

### 3.0 Create Project Repo

This is a **different repo from the `vertair` platform repo** cloned in Phase
0's prerequisites — a brand-new, empty repo that will hold the actual
application being built. `init-project.sh` (3.1 below) only pushes into an
existing repo, it never creates one.

- `[HUMAN]` Create the repo:
  ```bash
  gh repo create <org-or-user>/<project-name> --private
  ```

### 3.1 Project Initialisation

The supported way to initialize a project whose name, deployment target,
and stack are already decided is `--config`, pointing at a JSON file:

```bash
cd ~/vertair && ./scripts/init-project.sh --config <file>
```

Those three decisions come from that file's `project.name`, `project.type`,
and `project.stack` fields. They are validated up front and then bound —
not prompted for, and the agent must not re-ask them or change them once
the file has validated. A runnable example is
`scripts/init-project.example.json`; the currently supported `type`/`stack`
values are published in `setup/graphs/engine/lib/config/catalog.js`.
`GitHub HTTPS URL` and `GH_TOKEN` are still prompted for either way.

**Before running this**: `docker` must be on the path; the script checks
for it before asking anything. Memory need not have run: the script creates
the shared harness volume, `vertair-harness` (see 2.6 Memory), when it is
absent, and stops if `docker volume create` fails.

Without `--config`, the alternative is the fully interactive flow:

```bash
cd ~/vertair && ./scripts/init-project.sh
```

This prompts for: project name, GitHub HTTPS URL, `GH_TOKEN`, and
deployment target. Initializes in **local mode by default** — local mode
is the unconditional default, Jira mode cannot be chosen at init — no Jira
project key is asked for and no Jira API call is made. Deployment-target
boilerplate selection (currently `web` or `desktop`) is also represented
as a graph node — `setup/graphs/deployment-target-boilerplate.graph.yaml`
— which resolves the target from the project's
`.vertair-config-identity.json` file's `type` field when the project was
initialized with `--config`, rather than asking again; an unsupported
target reaches that graph's remediation node (or this script's own
equivalent guidance) rather than an empty, unexplained repository.

Creates:
- `projects/<name>/docker-compose.yml` — network, env file, build args (`VERTAIR_UID`, `VERTAIR_GID`), the `./src:/workspace` mount (the project's checkout, which agents read), the `./trees:/trees` mount (where each agent that writes code works in its own directory), agent-docs mount (which carries the module manifests at `/agent-docs/modules`), and the harness mount: the project's subdirectory of `vertair-harness` at `/home/vertair/.claude/projects`, so the agent sessions the container runs survive a recreate and reach Memory
- `projects/<name>/trees/` — the writers' working directories, owned by the owner of `src`; a re-run adds the `/trees` mount to a compose file that lacks it
- `vertair-harness:/<name>/` — the project's subdirectory of the shared harness volume, owned by the harness user; created on every run, so a re-created volume gets it back
- `projects/<name>/.env` — `PROJECT_NAME`, `REDIS_HOST`, the Claude credential (`ANTHROPIC_API_KEY` for `authMethod` `api-key`, `CLAUDE_CODE_OAUTH_TOKEN` for `oauth-token`), `GITHUB_URL`, `GH_TOKEN`
- `projects/<name>/src/CLAUDE.md` — project notes stub
- GitHub branches `dev`, `beta`, `prod` with branch protection rules

Pass `--connect-jira` to additionally prompt for a Jira project key and
perform one-time Jira-instance bootstrapping for this project (creates the
Jira project, the Vertair Kanban workflow, and applies custom fields to its
screens) — this is always an explicit, separate opt-in, never offered by
the default flow above.

**Before running this**: `JENKINS_GITHUB_USER` must be set in `~/vertair/.env` (the platform `.env`, not the project's) — see `.env.template`. Without it, `dev` branch protection is still applied but `beta`/`prod` protection is skipped with a warning. Also, applying branch protection at all requires the `GH_TOKEN` you provide here to include **Administration: Read and write** on top of its Contents/Pull requests/Metadata scopes (see 3.2 below) — without it, the branch-creation step still succeeds but each protection call gets a `403` and prints a warning to configure it manually per `setup/JenkinsConfig.md` §7.

**Manual step after init, every time it is run by hand**:
- `[HUMAN]` Restart the PM Agents container once the script has finished:
  ```bash
  docker restart pm-agents
  ```
  It reads `projects.json` and each project's Core token only when it starts,
  so until it restarts the new project has no PM Agent. The script does not
  restart it for you, because a restart ends the work the container has in
  hand and only you know whether that is acceptable. The full install
  (`scripts/startup/`) does this restart in its own step, so skip it there.

**Manual step after init, only if `--connect-jira` was used**:
- `[HUMAN]` In Jira: **Project Settings → People → Add Member** — add the service account with role Member
- `[HUMAN]` Configure board columns: **Board Settings → Columns** — add Shovel Ready and In Review, remove Selected for Development

### 3.2 Container Setup

```bash
cd ~/vertair/projects/<name>
cp ~/vertair/Docker\ Templates/Dockerfile-node.template ./Dockerfile   # or python/tauri template
```

Which user-management syntax the chosen template needs (Alpine's
`adduser`/`deluser` vs. Debian/Ubuntu's `useradd`) is a base-image-family
branch point, also represented as a graph —
`setup/graphs/base-image-family.graph.yaml` — walkable against a
Dockerfile to confirm which family it's in before customising it further.

Customise the Dockerfile for the repo's tech stack, then:

```bash
docker compose build && docker compose up -d
docker ps  # verify running
```

**Each container's `.env` must have**:
- `ANTHROPIC_API_KEY` — Claude Code auth when the platform's `authMethod` is `api-key`; `CLAUDE_CODE_OAUTH_TOKEN` instead when it is `oauth-token` (mint it once with `claude setup-token` and paste it into `.env`)
- `PROJECT_NAME` — must match the project name used at 3.1 (and the Jira project name, if `--connect-jira` was used)
- `REDIS_HOST=vertair-redis`
- `AGENT_CHANNEL_SUFFIX=<role>` — optional; omit it and the container consumes every role's stream. Set it (e.g. `backend`) only to narrow the container to that role
- `GH_TOKEN` — fine-grained PAT scoped to this repo only, needing Contents/Pull requests/Metadata read-write plus **Administration: Read and write** (the last one is only needed at Phase 3.1's branch-protection step, above — a token missing it still works for everything else)

The container needs the `../../setup:/agent-docs:ro` mount, from which the runtime reads the module manifests under `/agent-docs/modules` to resolve its roles — the whole-directory mount, not a per-file selection: the runtime requires the rest of the commons at startup, so a container mounting only the definitions relevant to its own role cannot start the runtime at all.

### 3.3 Project Notes (CLAUDE.md)

`init-project.sh` generates a stub at `projects/<name>/src/CLAUDE.md` (visible inside the container as `/workspace/CLAUDE.md`). Fill it in before the first agent run. The file holds only what the code cannot tell an agent. Agents find the project's layout by listing and searching the tree, so the file has no list of directories, entry points or agents.

- `[HUMAN]` Complete each section:
  - **Framework / Runtime** — e.g. `Node 22 + Express`, `plain HTML/CSS`, `React + Vite`
  - **Conventions** — anything non-obvious: CSS modules, naming patterns, auth approach
  - **Test Framework** — what's configured, or `none`

The Refinement Agent learns which agents it may use from the `## ALLOWED AGENTS` list in each dispatch, which comes from the project's enabled modules. Do not list agents in this file.

### 3.4 Verify Claude Code and Git Access

```bash
docker compose exec dev claude --print "say hello" --dangerously-skip-permissions
docker compose exec dev gh auth status
```

### 3.5 Start the Agent Runtime

```bash
docker compose exec dev pm2 start tini --name subscriber --interpreter none -- -s -- node /agent-docs/runtime/main.ts
docker compose exec dev pm2 list  # verify running
```

### 3.6 Jenkins Pipeline

Add this repo's CI job to `jenkins/jenkins.yaml` before `./scripts/init-jenkins.sh` runs: a `multibranchPipelineJob` entry under `jobs:`, naming this project's repo, modelled on the `hello-world-pipeline` job there (`setup/DEVOPS_HANDBOOK_v1.md`, Jenkins Setup: "a project's CI job is added to it by hand before `init-jenkins.sh` runs"). The job is configuration as code: one created only in Jenkins' UI lives only in Jenkins' data, and is lost with it.

- Job scans for branches + PRs containing a Jenkinsfile
- GitHub PAT credential (`github-token`) must be set as `usernamePassword`
- The job auto-registers a GitHub webhook on first scan — tunnel must be live

For deployment target-specific pipeline steps:
- **Web (static)**: `npm run build`, deploy artifacts to hosting
- **Web (SSR/container)**: build and push Docker image
- **Mobile (Expo EAS)**: `eas update` on merge to `dev`/`beta`; `eas build` + `eas submit` is human-triggered
- **MCP package**: `npm publish` or `pip publish` on merge to `beta`/`prod`

**Prompt the DevOps agent** to write the Jenkinsfile for this project by copying `setup/Jenkinsfile.template` and filling in the TODO blocks above — see Phase 2.3.

### 3.7 Release Promotion (approved release, not manual)

There is no manual `beta → prod` PR for a human to open, and no person merges
the release PR by hand. `prod` changes only through a release.
`docs/release-strategy.md` § Cutting and promoting a release states the whole
flow. In a local project:

1. The person creates a release in Vertair's Tasks view ("New release"),
   opens it in the work item modal and chooses "Request release". The release
   goes `proposed` → `in-progress`, and the `release-candidate` job starts.
2. The job pins the commit that Beta runs (the ref
   `refs/vertair/beta-deployed`, or the tip of `beta` when that ref is absent)
   and sends Core the facts of the cut. Core applies the queue gate to what the
   candidate contains and answers `cut`, `refused` or `not-requested`. On
   `refused`, Core writes one comment on the release that names what blocks and
   moves the release back to `proposed`.
3. On `cut`, Core records the candidate, its criteria, draft notes and a
   proposed version. The job cuts `release/<candidate>`, opens the
   `release/<candidate> → prod` PR, deploys a private preview and reports the
   candidate. The release goes to `in-review`.
4. The person looks at the preview, decides each criterion, edits the notes,
   confirms or changes the version and chooses "Approve release" in the work
   item modal. That approval is the only way a release reaches `done`. A
   person who does not accept the release chooses "Cancel release".
5. `production-promote` checks the approval against the recorded candidate,
   the PR, `prod` and the version tags, then merges with a merge commit,
   deploys the candidate's existing artifact and places an annotated version
   tag on the merge commit. When a check fails, it stops before the merge and
   comments on the release.

The approval check does not protect the code host credential. The one
`GITHUB_TOKEN` serves a project's own builds and `production-promote` alike,
so a project's build could merge into `prod`, or push a tag, without an
approval. The job's checks make sure only that Vertair's own release flow
ships what a person approved.

An agent never requests, approves or cancels a release. No one creates,
requests, approves, edits or cancels a release in the Django admin.

A project with an external tracker keeps its flow: the queue gate applies at
the request, the move of the release ticket to **Done** starts
`production-promote`, no approval is recorded, and only a desktop project is
tagged.

---

## Phase 4: End-to-End Test

*Write this test based on the topology from Phase 0. The scenario below is a template — adapt it to the project's repository and agent roles in the project.*

### Create the test story

In Jira, create a story with all required schema fields filled in. Example for a backend-only project:

- **Summary**: `[TEST] Hello World endpoint`
- **Behavior**: `The API exposes a GET /hello endpoint that returns { "message": "Hello, World!" } with status 200`
- **Acceptance Criteria**: `GET /hello returns 200 with body { "message": "Hello, World!" }`
- **Constraints**: `Response must be JSON. No authentication required.`
- **Edge Cases**: `N/A`
- **Out of Scope**: `Authentication, rate limiting, logging`
- *(Leave Agent field blank — ScrumMaster sets it)*

Adapt the story to match what the project's actual agents can implement.

### Validation legs

**`core` leg** (ScrumMaster is not a Jira client and receives no Jira
webhook — `canonical-delivery-state.md` REQ-09):
- Verify `core` receives the webhook: `cd ~/vertair/services/core && docker compose logs api consumers`
- Verify Agent field on the story is set to `refinement-agent`, by `core`'s
  outbound writer
- Verify a comment appears: "Ticket received. Assigned to Refinement Agent for decomposition." — posted by the writer, through `core`'s one comment path
- Verify story passes schema validation (no block comment)

**Refinement leg**:
- Verify ScrumMaster's dispatch consumer, on the story's `work_item.status_changed` to `ready`, dispatches to the Refinement Agent — the same dispatch path every agent uses, not a Jira-specific one
- Verify Refinement Agent creates subtasks as canonical work items, which `core`'s writer mirrors into Jira as Sub-tasks — **only for agent types that exist in this project**
- Verify a completion comment is posted on the parent story

**Dev agent leg** (repeat for each subtask):
- Verify ScrumMaster dispatches to the correct agent channel
- Verify subtask transitions to In Progress
- Verify agent reads the correct definition from `/agent-docs` and works in its own directory under `/trees`, not in `/workspace`
- Verify subtask transitions to Done with a completion comment, and that its story waits at In Review once every subtask is Done and its story check passes on Beta: ScrumMaster creates `Verify story: <id>` for the Quality Engineer, who judges the application at the Beta address, and only its pass moves the story (a project with an external tracker keeps the earlier behaviour)
- Verify that a failed story check creates a subtask "Fix story check: <story>" (at most two for one story, after which the story is parked for a person), and that no commit status or branch protection depends on the verdict: a green build merges whatever it says

**Jenkins leg**:
- Verify Jenkins detects the PR
- Verify tests run and pass
- Verify Jenkins auto-merges to `dev`

---

## End-to-End Test: Platform Startup

*The end-to-end test for an installation brought up by Platform Startup.
Phase 4 above is a Jira scenario and Jira is outside that flow, so this is
a separate test, not a variation of it. Run it once, after `docker compose up`
reports the platform is up.*

The leg this proves is the one that matters: a story written by hand in
Django admin reaches the project container's agent.

### Write the story

Open `http://127.0.0.1:9100/django-admin/`. It sends you to
`/accounts/login/`: log in as the `VERTAIR_ADMIN_USER` account from `.env`
with its password. The first login leads to enrolment (confirm the
password, add the secret to an authenticator app, give the code it shows,
and keep the recovery codes); every later login takes the password and a
current code. If you are locked out, `docs/UserGuide.md` ("Accounts")
lists the host commands that restore access.

Under **Workitems → Work items**, add a work item:

- **Project**: the `project.name` from `vertair.config.json`
- **Type**: `story`
- **Display name**: `[TEST] Hello World endpoint`
- **Status**: `proposed`
- **Assignee agent id**: `refinement-agent`
- **External key**: leave it empty. It is the Jira issue key a work item
  mirrors; this flow has no Jira integration configured, and dispatch does
  not check it either way — a non-blank value on a local-mode work item
  saves fine and is simply not read, so the item still dispatches and
  displays by its canonical id. Leave it blank here since there is no Jira
  issue for it to name.

It takes three saves, in this order, and the order matters:

1. **Save the work item.** The **Work item story detail** section is not on
   the add form at all — it belongs to the saved object.
2. **Re-open it, fill in the story schema fields** (Behavior, Acceptance
   Criteria, Constraints, Edge Cases, Out of Scope) and save again,
   leaving the status at `proposed`.
3. **Re-open it once more, change Status to `ready`, and save.**

Filling in the story fields and moving to `ready` in the same save does
not work: the admin saves the work item before its story detail, so the
status change is rejected for the fields it cannot see yet.

`ready` with an assignee is what makes a work item eligible for dispatch;
nothing is dispatched before that.

### Validation legs

**Core service leg** — the write was recorded and published:

```bash
docker logs core-relay --tail 50     # the relay is running
docker exec vertair-redis redis-cli XLEN vertair:workitems:<project>:events   # the outbox row was published
```

The relay's log shows `[relay] starting outbox relay loop` once per start
and nothing per row, so it confirms only that the relay is up. Publication
is confirmed by the stream: its length increases by at least one when the
story reaches `ready`.

**ScrumMaster leg** — the event was consumed and dispatched:

```bash
docker logs scrummaster --tail 50
docker exec vertair-redis redis-cli XLEN vertair:agent:<project>:refinement
```

ScrumMaster's log names the work item and the agent it dispatched to. If
the event stream grew but nothing was dispatched, check that the project
is listed in `services/scrummaster/config/projects.json` and that
ScrumMaster has been restarted since it was added — it reads that file
once, at startup.

**Work-item consumer leg** — the commands the dispatch produced were
consumed:

```bash
docker exec vertair-redis redis-cli XINFO GROUPS vertair:workitems:<project>
docker logs core-consumers --tail 50
```

A `core` group has to be listed, and the log has to name the project.
The core service reads
`services/scrummaster/config/projects.json` once at startup, exactly as
ScrumMaster does, and creates each listed project's consumer groups then.
If the group is missing, that service is older than the project's
registration: a story is dispatched, the commands that follow it land on
the stream, nothing reads them, no subtask is ever created and no agent
runs — with no error in any log. Make it re-read:

```bash
cd ~/vertair/services/core && docker compose restart api consumers
```

**Project container leg** — the agent ran:

```bash
docker exec <project>-dev pm2 list             # subscriber (the runtime's pm2 name): online
docker exec <project>-dev pm2 logs subscriber --lines 50 --nostream
```

The runtime's log shows the task being received and Claude Code being
invoked. This is also the first proof that the container's Claude Code and
its `gh` credentials work — Phase 3.4's verification, done for real rather
than as a separate hello-world call.

**Deliverable leg** — the work reached GitHub:

The agent's branch and pull request appear on the repository named by
`repository.url` in `vertair.config.json`. A pull request there is the
deliverable of a story.

### If a leg fails

Each leg names the container whose log explains it. `.vertair/status.json`
records what initialization believed about every service's health at the
moment it finished; a service healthy there but silent here has stopped
since, and `docker ps` will say so.

---

## Continuing Support

### Rotating secrets / updating tokens

Update the value in the relevant `.env` file, then restart the service that uses it:

```bash
# Jira credentials (e.g. JIRA_TOKEN) — update ~/vertair/.env, the platform
# .env, then re-run platform startup so derive-env.sh re-derives
# services/core/.env and restarts core, the platform's only Jira client

# Jenkins (update via JCasC reload)
curl -X POST http://localhost:8080/configuration-as-code/reload \
  -u "admin:$JENKINS_ADMIN_PASSWORD" -H "$(get_crumb)"

# App container (e.g. ANTHROPIC_API_KEY or CLAUDE_CODE_OAUTH_TOKEN)
cd ~/vertair/projects/<name> && docker compose restart
```

### Updating agent definitions

Agent definitions in `~/vertair/setup/modules/` are mounted as live volumes into all running containers. A `git pull` on `~/vertair` is sufficient — no container restart required.

```bash
cd ~/vertair && git pull
```

### Restarting services

```bash
# ScrumMaster — config change (no image rebuild)
cd ~/vertair/services/scrummaster && docker compose up -d --force-recreate scrummaster

# Jenkins — config change (no image rebuild) or credential rotation
(set -o allexport; source ~/vertair/.env; set +o allexport
 docker compose -f ~/vertair/jenkins/docker-compose.yml up -d --force-recreate)

# Any service — code change requiring image rebuild
docker compose up -d --build
```

### Monitoring

```bash
# ScrumMaster activity
cd ~/vertair/services/scrummaster && docker compose logs -f

# Agent runtime (inside a project container; its pm2 name is subscriber)
docker compose exec dev pm2 logs subscriber

# Jenkins build history
open https://jenkins.yourdomain.com
```

### Changing a work item's status safely

A status change reaches Core in one of two ways: the HTTP request `POST /admin/work-items/<id>/transition`, or a `transitionStatus` command on the project's command stream. Both accept an optional `expectedStatus` beside `status`. Send it when the change is right only if nobody else has moved the item first.

```json
{"status": "in-progress", "expectedStatus": "in-review"}
```

A delivered story's `done` comes only from the acceptance write, so neither way moves such a story to `done`.

Core decides in this order:

| The item's present status | What happens |
|---|---|
| Already the requested `status` | Nothing changes, whatever was expected |
| Neither the requested nor the expected status | The change is refused with the code `EXPECTED_STATUS_MISMATCH` |
| The expected status | The change goes ahead, and every other check still applies |

- **Without `expectedStatus`**, or with `null`, the present status is not compared.
- **Status names are compared exactly as Core stores them**, a project's custom statuses included. An expected status that does not exist never matches.
- **A refused HTTP request** is answered 409. The message names the present status and the expected one. The item gets no history entry and no comment. Read the item again before you decide whether to repeat the request.
- **A refused command** is not retried. It goes to the dead-letter stream, and the item gets one comment with the same message, even when the command is delivered again.
- **A repeated status is reported as no change.** The HTTP answer carries `statusChanged`: `true` when this request changed the status, and `false` when the item was already there. A command writes one line to Core's log, which names the item and ends with `no change`.
- **In a project that Jira tracks**, Core compares the expected status with its own record once, before it sends the change to Jira. A person can still move the issue in Jira in between. The answer is 202 and carries no `statusChanged`, and a status the item already has is still sent.
