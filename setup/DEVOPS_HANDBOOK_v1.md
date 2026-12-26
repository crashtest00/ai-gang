# Vertair - DevOps Handbook
## Continuous Integration & Delivery for Containerized Workspaces

**Purpose**: Reference guide for the Vertair DevOps agent. Covers CI/CD architecture, tooling decisions, and operational procedures for maintaining the Vertair development lifecycle.

**Date**: March 19, 2026
**Version**: 1.0 - Jenkins CI/CD Foundation

---

## Table of Contents
1. [DevOps Philosophy](#devops-philosophy)
2. [CI/CD Architecture](#cicd-architecture)
3. [Jenkins Setup](#jenkins-setup)
4. [Jira Integration](#jira-integration)
5. [The Full Lifecycle](#the-full-lifecycle)
6. [Troubleshooting](#troubleshooting)

---

## DevOps Philosophy

### Guiding Principles

The Vertair DevOps layer is designed around the same core value as the development layer: **isolation without friction**. Each project container is self-contained during development; the CI/CD pipeline must honor that boundary while still providing centralized visibility and control.

Key principles:

**1. One Project, One Droplet**
Each project runs on its own droplet with its own Jenkins instance. There is no shared CI/CD infrastructure between projects. The `vertair` repo is the canonical source — cloning it on a fresh droplet and running the bootstrap scripts is all that is needed to stand up a fully working project. Zero external dependencies on other projects or shared services.

**2. Tickets Drive Everything**
Work originates as a canonical work item in Django/`core`, the platform's record of all work. The Refinement Agent interprets work items and breaks them into subtasks. Nothing gets built that doesn't trace back to a work item.

**3. Build Once, Promote**
Artifacts built in a project container are promoted through environments (beta → production), never rebuilt. What passes tests is exactly what gets deployed.

**4. Humans Gate Quality, Jenkins Gates Correctness**
Tests are an automated gate — Jenkins enforces them without exception. Human review happens on the Beta VM, where a merge to `dev` is deployed, not in the PR. A delivered subtask of a story moves to Done by itself, and its story waits at In Review for a person once its story check passes on Beta (a story no longer moves there just because its children are done); any other delivered item moves to In Review. A person accepts a delivered story in Vertair's acceptance view: the person opens the story, reads each criterion with the check's verdict, and accepts the story or sends it back. When the human accepts a story, or marks any other work item Done, they are saying "this is correct" — Jenkins then promotes it. Production promotion is always a deliberate human action.

---

## CI/CD Architecture

### The Complete Picture

Each project lives entirely on its own droplet. There is no shared CI/CD infrastructure between projects.

```
┌──────────────────────────────────────────────────────────────┐
│ Django/core — the canonical work record                      │
│  - Work items created / updated                              │
│  - ScrumMaster reads core’s events, routes work to dev agents│
│  - Human requests a Release → ScrumMaster → Jenkins          │
│  - Human approves the Release → ScrumMaster → Jenkins        │
│  Jira is optional, off for a new project. Where one is in    │
│  Jira mode, core — never ScrumMaster — is its only client.   │
└─────────────────┬──────────────────────────────────────────┬─┘
                  │ Canonical events / commands               │ Release requested / done
                  ↓                                          ↓
┌─────────────────────────────────┐   ┌────────────────────────────────────┐
│ GitHub                          │   │ Project Droplet — Jenkins          │
│  - Branch created per ticket    │   │  - release-candidate: pins Beta's  │
│  - Agent commits code           │   │    SHA, cuts release/<sha>, opens  │
│  - PR opened → triggers Jenkins │   │    the frozen PR, deploys preview  │
└────────────────┬────────────────┘   │  - production-promote: merges the │
                                       │    frozen PR, redeploys the same  │
                                       │    artifact                       │
                                       └────────────────────────────────────┘
                 │ Webhook (PR events)
                 ↓
┌─────────────────────────────────────────────────────────────┐
│ Project Droplet (one per project)                           │
│                                                             │
│  ┌──────────────────────────────────────┐                   │
│  │ Jenkins Container                    │                   │
│  │  - Config generated from vertair     │                   │
│  │  - Receives GitHub PR webhooks       │                   │
│  │  - Auto-merges on green tests        │                   │
│  │  - Reports failures to core, no Jira │                   │
│  └──────────────┬───────────────────────┘                   │
│                 │ Executes inside project container          │
│                 ↓                                           │
│  ┌──────────────────────────────────────────────────────┐   │
│  │ Project Containers (fe, be, etc.)                    │   │
│  │  ├── Install dependencies                            │   │
│  │  ├── Run tests                                       │   │
│  │  └── Build artifact                                  │   │
│  └──────────────────────────────────────────────────────┘   │
│                                                             │
│  ┌──────────────────────────────────────────────────────┐   │
│  │ ScrumMaster + Redis                                  │   │
│  └──────────────────────────────────────────────────────┘   │
└────────────────┬────────────────────────────────────────────┘
                 │ Deploy on merge (automatic)
                 ↓
              [dev] ──ff──▶ [beta] ──Release ticket──▶ [prod]
                            (every merge)   (candidate cut, then
                                              Done = production-promote)
```

### Why Jenkins Per Project

| Approach | Verdict |
|----------|---------|
| Shared Jenkins across projects | ❌ Creates cross-project dependency — one droplet failure affects all projects |
| **Jenkins per project droplet** | ✅ **Chosen** — fully self-contained, zero external dependencies |

The core constraint is that each project must be bootstrappable from a fresh droplet by cloning `vertair` and running the init scripts. A shared Jenkins would break that guarantee. Jenkins config lives in `vertair` at `jenkins/`, and `init-jenkins.sh` builds and runs it from there on each droplet — the codebase stays DRY but each deployment is independent.

### One Repository Per Project

A project is one repository, worked by one container. Run `init-project.sh`, then run `init-repo.sh` once for that repository. The repository gets its own branches, branch protection, GitHub webhook and Jenkinsfile.

---

## Jenkins Setup

### Jenkins Container (Per Project)

Jenkins runs as its own persistent container on the project droplet, alongside the project's app containers, ScrumMaster, and Redis.

**Directory layout:**
```
~/vertair/
├── setup/                    # Agent definitions (read-only mounts)
├── jenkins/                  # The one Jenkins config; init-jenkins.sh builds and runs from here
│   ├── Dockerfile
│   ├── docker-compose.yml
│   ├── jenkins.yaml          # JCasC — credentials, job DSL
│   └── plugins.txt           # Plugins baked into image at build time
├── projects/
│   └── hello-world/          # Generated by init-project.sh
│       ├── src/              # Project source (git root)
│       ├── docker-compose.yml
│       └── .env
└── scripts/
    ├── init-jenkins.sh       # One-time: build and start the Jenkins master
    ├── init-project.sh       # Bootstrap: project folder and registration (Jira only with --connect-jira)
    └── init-repo.sh          # Branches, protection, webhook, Jenkinsfile for the project's repository
```

There is one Jenkins config, at `~/vertair/jenkins/`, and no per-project copy.
`init-jenkins.sh` builds the image and starts the master straight from that
directory: `Dockerfile`, `docker-compose.yml`, `plugins.txt` and `jenkins.yaml`
are all used as they are, with nothing project-specific to fill in. The one
exception is `jenkins.yaml`'s `jobs:` block, which is inherently
project-specific (the per-project CI job's `multibranchPipelineJob`, naming that
project's own repo, alongside the release jobs that are not), so a project's CI
job is added to it by hand before `init-jenkins.sh` runs.
`hello-world-pipeline` is not a placeholder template job waiting to be renamed:
it is the hello-world test project's own job, added the same way (BF-07
decision 6.1).

**Start Jenkins** (run once by `init-jenkins.sh`, not by `init-project.sh`):
```bash
# Jenkins is started by ./scripts/init-jenkins.sh, once.
# To check status afterwards:
docker ps | grep jenkins

# Access UI
# http://localhost:8080
```

See `jenkins/Dockerfile`, `jenkins/docker-compose.yml`, and `jenkins/jenkins.yaml` for the canonical config. See `setup/JenkinsConfig.md` for the full setup checklist.

### Jenkins Plugins

Plugins are baked into the Docker image at build time via `jenkins/plugins.txt` — no manual install step. See `jenkins/plugins.txt` for the full list.

### Jenkinsfile (Per Project)

Each project has a `Jenkinsfile` in its root directory, copied from the
canonical template at `setup/Jenkinsfile.template` with its TODO blocks
(install, test, build, deploy-to-Beta-VM) filled in for that project's tech
stack. Jenkins reads this file to know how to build, test, and deploy that
specific project. Don't hand-roll a Jenkinsfile from scratch or from an old
copy of this handbook — the template is the source of truth and already
implements the shared parts (auto-merge to `dev`, promotion to `beta`,
publishing `beta_deployed` (its `pull_requests` list and a `merged_commits` list pairing each promoted commit's full hash with its merged pull request's URL, or null) on a successful dev build and `pipeline_retry` on failure, over the gateway stream, for the platform to act on).

What the template does NOT cover — release candidates and production
promotion — lives centrally in `jenkins/jenkins.yaml` instead
(`release-candidate`, `production-promote`, `release-preview-teardown`; see
`setup/JenkinsConfig.md` §6), because those are triggered by ScrumMaster from
a canonical Release work item batching work across many projects' pipeline
runs, not by anything project-specific.

### GitHub Webhook Configuration

Registered automatically by `init-repo.sh` for the project's repository. For manual registration or verification:

1. Go to repository → Settings → Webhooks
2. Confirm a webhook exists pointing at `http://<droplet-ip>:8080/github-webhook/`
3. Content type: `application/json`
4. Events: **Pull requests** + **Pushes**

---

## Jira Integration

**Retired, v5.2 (Canonical Delivery State REQ-06).** Through v5.1, Jenkins
kept its own Jira connection and commented on, and transitioned, the ticket
its branch name named by grepping a Jira-key regex out of it. From v5.2
Jenkins holds no Jira credential and writes to no tracker at all: it
publishes a canonical event (a successful deployment, or a failed build's
promoted pull requests), and `core`'s outbound writer makes the Jira write,
for a project in Jira mode, through v5.1's client. This section now
describes that writer's connection, not Jenkins'.

Jira is optional, per project. A project connects through the `connect_jira`
management command, run in `core`'s environment (`canonical-delivery-state.md`
REQ-10), which holds the client's credentials — `JIRA_URL`, `JIRA_EMAIL` and
`JIRA_TOKEN` in the platform `.env`, carried into `services/core/.env` by
`scripts/startup/derive-env.sh`. Nothing is configured in Jenkins: there is no
Jira plugin, no `jira-token` credential and no JCasC site block in
`jenkins/jenkins.yaml` to set up, and no connection test to run there.

### Branch Naming Convention

Branch names carry a work item's `<reference>` — its `External key` when the
prompt shows one, its `Work item id` otherwise (`setup/modules/core/instructions/devops-agent.md`
§Key Conventions) — not a Jira-key regex. Jenkins extracts no key from a
branch name for any tracker purpose: both sites that used to do so are
removed, not relocated (REQ-01).

### Workflow States

Status lives on the canonical work item in `core`. Where a project is in
Jira mode, `core`'s outbound writer makes the equivalent Jira write and the
canonical status then follows from Jira's webhook — no canonical row changes
before the webhook returns.

```
backlog → in-progress → in-review → done
            ↑               ↑           ↑
     ScrumMaster       core, on a     Human accepts on beta
     dispatches the    beta           (no promotion fires —
     item              deployment     beta already has it)
                       Jenkins
                       reports

A delivered subtask of a story skips in-review:

backlog → in-progress → done  (core, on the deployment report)

Its story, once every subtask is done and Beta runs them:

in-progress → story check on Beta → in-review → done
              (Quality Engineer)    (on a pass)  (a person, in the
                                                  acceptance view)
```

| Transition | Who / What |
|---|---|
| backlog → in-progress | ScrumMaster, on dispatching the subtask to a dev agent — published to `core` as a canonical command, through the writer for a Jira-mode project |
| in-progress → in-review | `core`, on the canonical beta-deployment event Jenkins publishes (no tracker identifier), for any delivered item that is not a subtask of a story — through the writer for a Jira-mode project (REQ-04, REQ-05) |
| in-progress → done | `core`, on the same event, for a delivered subtask of a story. The deployment report never moves the story itself |
| story → in-review | `core`, when the story's own check passes. When every subtask of a story is done and a Beta deployment contains them, `core` makes a story check due and ScrumMaster creates it (`Verify story: <id>`) for the Quality Engineer, who judges the application that runs at the Beta address; the pinned commit serves only to read the code. A failed check creates a subtask "Fix story check: <story>", at most two for one story, and the next failure parks the story for a person. A check that ends without a verdict leaves one comment on the story, and a person runs it again by moving the check to `ready`. In a project with an external tracker there is no story check, and the story keeps the earlier behaviour |
| in-review → done | Human (reviewing the change on the **Beta VM**, or moving the ticket in Jira) — means "accepted on beta," not a promotion trigger. In a project where `core` records status, a person accepts a story in the acceptance view: the person opens the story, reads each criterion with the check's verdict, and accepts the story or sends it back. `core` refuses every other move of a delivered story to done |

No component moves a ticket back from `in-review` on a failed build: Jenkins'
failure handler appends the failure comment through `core`'s comment path and
leaves the work item's status as it is (REQ-01). Neither the story check
nor a pull request's check publishes a commit status, and no branch
protection depends on their verdict: a green build merges whatever the
verdict says. Story/Sub-task done never
triggers Jenkins. Production only moves via a separate Release work item —
see The Full Lifecycle and Production Promotion below for the full flow.

---

## The Full Lifecycle

### End-to-End Flow

```
1. WORK ITEM CREATED
   Human creates a work item in `core` (e.g. "Add password reset flow")
   ScrumMaster assigns to Refinement Agent

2. REFINEMENT AGENT
   - Reads ticket
   - Decomposes into subtasks (backend API, frontend UI, tests)
   - Sets the assigned agent on each subtask
   - Moves subtasks to ready

3. SCRUMMASTER
   - Receives the canonical work-item event from `core` on its events stream
   - Reads the work item's full context from `core` — it never calls Jira;
     Django/`core` is the platform's only Jira client (V5.1 REQ-01)
   - Constructs prompt including agent definition path
   - Durably dispatches to the agent's Redis Stream (vertair:agent:{project}:{suffix})

4. SPECIALIST AGENTS WORK
   - Container's Streams consumer (setup/runtime/main.ts) invokes Claude Code with prompt
   - Agent reads definition file from this dispatch's own snapshot of
     /agent-docs, not from the mount: every dispatch copies the definitions,
     the role handbooks and the agent commons into a snapshot of its own and
     rewrites the prompt's paths onto it. So editing anything under
     /agent-docs on the host takes effect at the next dispatch and never
     inside a running session — nothing an agent reads changes under it
     mid-session. Each session logs the snapshot's content hash as
     VERTAIR_COMMONS_VERSION, which is the record of what it actually read.
   - Creates branch: feature/GANG-42-password-reset
   - Writes code inside project container
   - Opens PR on GitHub

5. JENKINS TRIGGERED (via GitHub webhook on PR open)
   - Reads Jenkinsfile from branch (copied from setup/Jenkinsfile.template)
   - Executes pipeline inside project container:
     ├── Install dependencies
     ├── Run tests
     └── Build artifact

   ON FAILURE:
   - Writes to no tracker. Publishes a `pipeline_retry` message naming the
     promoted pull requests (no ticket key); `core` resolves each to a
     work item, appends the failure comment there through its own comment
     path, and publishes a retry with the canonical work-item id —
     ScrumMaster redispatches that item's recorded owner from it
     (canonical-delivery-state.md REQ-01). The message also carries the
     failing stage and the end of the build log, and ScrumMaster puts both
     in the redispatched agent's prompt. The work item's status is left
     as it is. Two PR builds never reach this handler: one whose Jenkinsfile
     does not compile, and one that a Jenkins restart ended before its
     failure steps began. A listener inside Jenkins
     (`jenkins/init.groovy.d/pipeline-load-failure.groovy`) publishes the
     same message for each. For a Jenkinsfile that does not compile it
     carries stage `Jenkinsfile load` and the compile error as the log. The
     message for a build that a restart ended is marked `infrastructure`.
     See `setup/JenkinsConfig.md`, "What a failed build tells the platform"

   ON SUCCESS (PR build):
   - Queues the PR for auto-merge; GitHub squash-merges it into dev as soon
     as this build's status lands (i.e. after the build has ended)

   ON SUCCESS (dev build, triggered by that merge):
   - Re-runs install/test/build on dev's merged tip
   - Promotes that exact commit to beta (fast-forward)
   - Deploys beta's new build to the Beta VM automatically — no human step
   - Records the deployed commit in `refs/vertair/beta-deployed`, a ref that
     is neither a branch nor a tag. The next build promotes, deploys and
     names the pull requests from that record, not from `beta`, so a build
     whose deploy failed after it pushed `beta` deploys and publishes when it
     is re-run (BF-056)
   - Publishes a canonical event naming the promoted pull requests, the
     deployed SHA, the build identifier and the Beta URL, with no tracker
     identifier; `core` resolves each to a work item, posts the Beta URL
     and commit SHA as its evidence comment, and moves it to Done if it is
     a subtask of a story, or to In Review otherwise — through the outbound
     writer for a Jira-mode project, directly otherwise (REQ-04, REQ-05).
     A story is never moved by this report: once all its subtasks are done
     and deployed, its story check runs on Beta, and only a pass moves the
     story to In Review (projects with an external tracker excepted)

6. HUMAN REVIEW
   - Human reviews the change on the Beta VM
   - If satisfied: moves the work item to done. In a project where `core`
     records status, a story reaches done only through the acceptance view:
     the person opens the story, reads each criterion with the check's
     verdict, and accepts the story or sends it back. Either move to done
     means "accepted on beta," full stop. It does not trigger production
     promotion.

7. CUTTING A RELEASE (batched, deliberate)
   - When enough has accumulated on beta, a human creates a release in
     Vertair's Tasks view and chooses "Request release" in its work item
     modal: the release moves `proposed` → `in-progress`
   - ScrumMaster triggers the release-candidate Jenkins job, which pins the
     commit that Beta runs and asks `core` to cut it; `core` applies the gate
     to what the candidate contains
   - On a cut, Jenkins cuts release/<sha>, opens the frozen
     release/<sha> → prod PR, deploys a private SHA-pinned preview to the
     Beta VM, and reports it back to `core`; the release moves to `in-review`
   - See Production Promotion section below

8. PROMOTION TO PRODUCTION (the person's approval)
   - Human opens the release in its work item modal, reviews the preview,
     decides each criterion and approves; the release moves to `done`
   - Jenkins checks the approval, merges the frozen PR, redeploys that exact
     already-built artifact to production — never rebuilding — and tags it
   - See Production Promotion section below
```

### Branch Strategy

Each project maintains three long-lived branches:

```
prod       ← production, advanced only by merging a frozen release/<sha> PR
beta       ← beta environment, fast-forwarded from dev on every merge
dev        ← integration branch; a merge here promotes to beta and deploys
  └── feature/GANG-42-password-reset   ← one branch per ticket
  └── bugfix/GANG-99-fix-login         ← bug fixes same pattern
  └── chore/GANG-7-deps-update         ← maintenance work

release/<sha>  ← cut from the commit Beta runs when a Release is requested;
                 frozen — never receives further commits; deleted once
                 its PR merges to prod
```

Feature branches are short-lived and trace to a work item. They are deleted after merge to `dev`: the integration build that the merge starts deletes the branch, and only while its head is still the merged commit, so a commit pushed later is never lost (`setup/JenkinsConfig.md` §6, "Merged branches"). The `dev`, `beta`, and `prod` branches are permanent and never deleted.

### Jenkinsfile Branch Gates

Jenkins pipeline behavior differs by trigger source. The first row runs
inside each project's own Jenkinsfile; the other two are the centrally
defined jobs in `jenkins/jenkins.yaml`, triggered by ScrumMaster from a
canonical Release work item's release event, not by any branch event:

| Trigger | Pipeline | On Success | On Failure |
|---|---|---|---|
| PR opened/updated against `dev` | Install, Test, Build, then queue auto-merge to `dev` | GitHub merges once the build's status lands; work item stays as it is | No tracker write; `pipeline_retry` names the promoted pull requests and carries the failing stage and the end of the build log, `core` resolves them and comments, ScrumMaster redispatches with both in the agent's prompt |
| Push to `dev` (the merge above) | Delete the merged branch, Install, Test, Build, then promote to beta + deploy | Publishes a canonical event naming the promoted pull requests; `core` comments the Beta URL + SHA and moves each resolved subtask of a story to Done, and any other resolved work item to In Review; a story moves to In Review only when its story check passes on Beta | No tracker write; `pipeline_retry` names the promoted pull requests and carries the failing stage and the end of the build log, `core` resolves them and comments, ScrumMaster redispatches with both in the agent's prompt |
| Release requested (`release-candidate` job) | Pin the commit Beta runs, ask `core` to cut it, cut `release/<sha>`, open frozen PR, deploy preview | Comment preview link + SHA on the Release work item in `core`; a refused cut ends the build without a failure, and `core` comments what blocks | Comment failure on the Release work item |
| Release abandoned (`release-preview-teardown` job) | Tear down preview, close the frozen PR into `prod`, delete `release/<sha>` | Nothing is left mergeable | Job fails; re-run it |
| Release → done (`production-promote` job) | Check the approval and the candidate, merge frozen PR, redeploy same artifact, tag, teardown preview | Comment confirmation on the Release work item | A failed check stops before the merge and comments the values that differ; any other failure comments the failed stage; a re-run continues after the last completed step |

Nothing here re-tests: the dev pipeline is the only quality gate. What
reaches the Beta VM, the preview, and production is exactly the artifact
that passed there — built once, never rebuilt.

---

## Production Promotion

### Release Promotion (beta → release/<sha> → prod)

The release promotion flow is stated once, in `setup/JenkinsConfig.md` §6 ("beta → release candidate" and "Release reaches `done` → production"). In short, for a project where Core records status:

1. A person creates a release in Vertair's Tasks view and chooses "Request release" in its work item modal. The release goes from `proposed` to `in-progress`.
2. `release-candidate` pins the commit that Beta runs (`refs/vertair/beta-deployed`, or the tip of `beta` when that ref does not exist) and sends `core` the facts of the cut. `core` applies the gate to what the candidate contains and answers `cut`, `refused` or `not-requested`. A refused release goes back to `proposed`, with one comment that names what blocks. On a cut, the job opens the `release/<sha> → prod` PR, deploys the preview and reports the candidate. The release goes to `in-review`.
3. The person opens the release in the work item modal, looks at the preview, decides each criterion, edits the notes, confirms or changes the version, and approves. This moves the release to `done`. Nothing else can move a release to `done`: not the Django admin, a command, an agent or a route. A person who does not accept the release cancels it.
4. `production-promote` checks the approval and the candidate before it changes anything, merges the frozen PR with a merge commit, redeploys the candidate's existing artifact without a new build, and places an annotated tag with the approved version on the merge commit. A failed check stops the job before the merge, with a comment on the release. The person cancels the release and requests a new one. No person merges the pull request by hand.

**What the approval check does not protect.** The pipeline's one code host credential serves a project's own builds and the `production-promote` job alike. A project's build could therefore merge into `prod`, or push a tag, without an approval. The job's checks make sure that Vertair's own release flow ships only what a person approved. They do not guard the credential.

No test gate is applied at promotion time — the dev pipeline already validated this exact artifact.

A project with an external tracker keeps its flow: the gate stays at the request, a move of the release ticket to Done starts the promotion, no approval is recorded, and only a desktop project is tagged, with the next patch number as a lightweight tag on the candidate.

### Reference Point for Rollback

`release/<sha>` (kept around after merge, not deleted) is the reference
point for rollback — it names the exact commit that shipped, with a PR
history showing exactly what it contained. Every project where Core records
status also gets an annotated tag with the approved version on the merge
commit, web and desktop alike. In a desktop project, that tag starts the
GitHub Releases distribution — see `/agent-docs/DESKTOP_HANDBOOK_v1.md`.

---

## Rollback Procedures

### When to Roll Back

Roll back production when a deployment causes an incident and a forward fix cannot be shipped quickly. Rolling back is always preferable to leaving a broken deploy live.

### Standard Rollback: Revert via a New Release

`prod`'s branch protection (see `setup/JenkinsConfig.md` §7) requires every
change to go through a PR merged by Jenkins' own credential — there is no
path for a direct `git push origin prod`, on purpose, so rollback goes
through the same Release work item mechanism as any other promotion, not around it:

```bash
# Identify the bad commit and revert it on beta (or dev, if beta has already
# moved on — either way this becomes a normal merge into beta)
git checkout beta
git revert <bad-commit-hash>
git push origin beta
```

Once Beta runs the revert, create and request a new release as usual. Its
candidate will include the revert; review the preview, approve it, and
`production-promote` ships the reverted state — no manual Jenkins step,
no direct push to `prod`.

### Emergency Rollback: Redeploy a Previous `release/<sha>`

If you need to restore production immediately without waiting for a new
Release work item to work through the normal flow, redeploy a previous
candidate directly using the same restricted deploy path production-promote
uses — this still goes to the Beta VM remote-deploy mechanism
(`beta-vm/deploy/deploy.sh`), not a raw push to `prod`:

```bash
# Find the last known good release branch
git branch -r --list 'origin/release/*' --sort=-committerdate | head -5

# Redeploy that exact artifact to production (reuses the image if it still
# exists on the Beta VM; rebuilds from that exact SHA otherwise)
# (Jenkins' deploy key and the recorded Prod host key: see
# JenkinsConfig.md, "How the deploy key reaches Jenkins")
ssh -i ~/.ssh/beta-deploy-jenkins -o IdentitiesOnly=yes -o StrictHostKeyChecking=yes \
    -o UserKnownHostsFile=<the deploy known_hosts file> \
    prod-deploy@$PROD_VM_HOST deploy <project> <last-good-sha>
```

The key is the one `scripts/setup-beta-vm.sh` generated, and the known_hosts file is
the one `DEPLOY_KNOWN_HOSTS_FILE` names in `~/vertair/.env`, with the Prod VM's host
key appended. An unknown or changed host key stops the command; do not bypass it with
`StrictHostKeyChecking=no`.

`prod`'s branch tip is intentionally left behind `release/<sha>` until a
proper revert-and-release closes the gap — the emergency path restores
service first; it does not rewrite branch history. Do not force-push `prod`.

### After Any Rollback

1. Confirm production is healthy
2. Open a bug work item documenting what failed and why
3. Assign to the relevant agent for a proper fix
4. Do not re-promote beta to production until the fix has been validated on beta

---

## Troubleshooting

### Jenkins Can't Reach Docker Socket

```bash
# Check Docker socket permissions
ls -la /var/run/docker.sock
```

A build-time `RUN usermod -aG docker jenkins` in the Dockerfile is not enough:
`docker.sock` is bind-mounted from the host, so its group GID is whatever the
*host* assigned it, which almost never matches the GID apt gives the `docker`
group inside the image. The jenkins container resolves this at startup
instead — see `jenkins/docker-entrypoint.sh`, which looks up whichever group
actually owns the socket's GID (creating one if none exists) and adds
`jenkins` to it before dropping privileges and starting Jenkins.

### Webhook Not Triggering Jenkins

```bash
# Check Jenkins is reachable from GitHub
curl http://<droplet-ip>:8080/github-webhook/

# Check firewall allows port 8080
ufw status

# Open if needed
ufw allow 8080
```

### Jira Comments Not Posting

Jenkins holds no Jira credential and makes no Jira call (REQ-06); a missing
Jira comment or transition is `core`'s outbound writer, not Jenkins.

```bash
# Verify core's own Jira credentials — JIRA_URL, JIRA_EMAIL, JIRA_TOKEN —
# are set, non-blank and not a placeholder in the running core container's
# environment (canonical-delivery-state.md REQ-10)
docker exec <core-container> env | grep JIRA_

# Confirm the project is actually in Jira mode and check the webhook
# registration connect_jira requires
docker exec <core-container> python manage.py shell -c \
  "from workitems import project_config; print(project_config.get_mode('<project>'))"

# A failed or missing Jira write is recorded as a webhook failure naming
# the work item and the step (canonical-delivery-state.md REQ-09) — check
# core's WebhookFailure records for the work item before assuming Jenkins
# or the network dropped something
```

### Pipeline Runs in Wrong Container

```bash
# Check Jenkinsfile docker image matches project tech stack
# Node project should use node:22-alpine
# Python project should use python:3.11-slim

# Verify volume mount path in Jenkinsfile args matches project directory
```

### Jenkins Out of Disk Space

```bash
# Check disk usage
df -h /var/lib/docker

# Clean old builds in Jenkins UI
# Manage Jenkins → Workspace Cleanup

# Or prune Docker
docker system prune -a
```

---

## Summary

### What the DevOps Agent Owns

✅ Jenkins master container — health, plugins, credentials
✅ Jenkinsfile templates — maintained and versioned
✅ GitHub webhook configuration — per project
✅ Deployment credentials — stored securely in Jenkins
✅ Pipeline failures — triage and resolution

### What the DevOps Agent Does NOT Own

❌ Project application code (specialist agents own this)
❌ Work item content (the Refinement Agent owns this)
❌ Production platform configuration (cloud engineering agent owns this)

### Key Files

| File | Location | Purpose |
|------|----------|---------|
| `Dockerfile` | `~/vertair/jenkins/` | Jenkins image definition |
| `docker-compose.yml` | `~/vertair/jenkins/` | Jenkins container config |
| `jenkins.yaml` | `~/vertair/jenkins/` | JCasC — credentials, job DSL |
| `plugins.txt` | `~/vertair/jenkins/` | Plugins baked into image at build time |
| `init-jenkins.sh` | `~/vertair/scripts/` | One-time: build and start the Jenkins master from `~/vertair/jenkins/` |
| `init-project.sh` | `~/vertair/scripts/` | Bootstrap: project folder and registration (Jira only with `--connect-jira`) |
| `init-repo.sh` | `~/vertair/scripts/` | Branches, protection, webhook, Jenkinsfile for the project's repository |
| `Jenkinsfile` | The repository root (generated) | The project's pipeline definition |
| This handbook | `~/vertair/setup/` | DevOps agent reference |

---

**Author**: Vertair - DevOps Team
**Version**: 1.0 - Jenkins CI/CD Foundation
**Date**: March 19, 2026
**Status**: Draft — Jenkins topology decided, implementation pending
