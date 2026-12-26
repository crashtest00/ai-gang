# Jenkins Configuration Log

Setup checklist and configuration record for the Vertair Jenkins master. Work through each section in order. Check off steps as completed.

**Reference:** the DevOps handbook, for architectural context. `JenkinsConfig.md` stays on the
`/agent-docs` mount (V5.0 Agent Commons Amendment 1, decision 14-2), but the handbook does not: a
dispatched DevOps session reads its own snapshot copy of it, at the path its dispatch context
gives — not `DEVOPS_HANDBOOK_v1.md` beside this file on the mount.

---

## 1. Jenkins Master Container

Handled by `scripts/init-jenkins.sh`. Prerequisites before running:

- `GITHUB_TOKEN` set in `~/vertair/.env`
- Docker and `docker compose` installed on the droplet

Jenkins' CPU and memory caps are `JENKINS_CPUS` (default `2.0`) and `JENKINS_MEMORY` (default `3g`), read from `~/vertair/.env`; the JVM heap is 25% of the memory cap. `jenkins/docker-compose.yml` mounts `jenkins/scripts` read-only at `/opt/vertair/jenkins/scripts`, where every job runs its scripts, and `projects/` read-only at `/vertair/projects`, from which the release jobs read a project's origin URL before cloning it into their own workspace with the `github-token` credential.

Jenkins itself holds no Jira credential (`canonical-delivery-state.md`
REQ-06): connecting a project to Jira is `core`'s `connect_jira` command,
which reads `JIRA_URL`, `JIRA_EMAIL` and `JIRA_TOKEN` from
`services/core/.env` (REQ-10) — unrelated to this section.

```bash
./scripts/init-jenkins.sh
```

- [ ] Script completes without errors
- [ ] `docker ps | grep jenkins` shows container running
- [ ] UI reachable at `http://localhost:8080`

### Docker Compose inside Jenkins

The image carries the Docker Compose plugin, so `docker compose` works in builds. `jenkins/Dockerfile` installs one fixed release (`COMPOSE_VERSION`) in `/usr/local/lib/docker/cli-plugins`, after it checks the download against the SHA-256 written beside the version. It does this for amd64 and arm64 only. The build stops on a checksum that does not match or on any other architecture.

A Jenkins that is already running gets the plugin only when its image is rebuilt and its container recreated:

```bash
docker compose -f jenkins/docker-compose.yml build
(set -o allexport; source ~/vertair/.env; set +o allexport
 docker compose -f jenkins/docker-compose.yml up -d)
docker compose -f jenkins/docker-compose.yml exec -u jenkins jenkins docker compose version
```

The second command loads `~/vertair/.env` first, because the compose file takes Jenkins' credentials from the calling shell.

Until then, Source's `Jenkinsfile` skips the five engine tests that need Compose and prints a `SKIPPED:` line.

- [ ] `docker compose version` prints the version in `jenkins/Dockerfile`

---

## 2. Plugins

Installed automatically at Docker image build time via `jenkins/plugins.txt`. No manual step needed.

Installed plugins:
- **Generic Webhook Trigger** — receives the release-job invocations ScrumMaster sends, carrying a canonical `workItemId`
- **Docker Pipeline** — runs pipeline steps inside project containers
- **GitHub** — PR webhook integration and status reporting
- **GitHub Branch Source** — required for `hello-world-pipeline`'s multibranch PR discovery and automatic webhook registration; not included in Workflow: Aggregator (`docs/ClaudeInstructions.md` §2.2)
- **Credentials Binding** — injects secrets into pipeline steps
- **Configuration as Code** — JCasC config applied on container start
- **Job DSL** — `release-candidate`, `production-promote`, `release-preview-teardown` and `pull-request-rebuild` jobs created on first boot (see §6); `jenkins-cache-retention-nightly` and `jenkins-disk-usage-sweep` jobs also created on first boot (see §10)

Also installed, as pipeline prerequisites rather than Vertair-specific
configuration: Git, Pipeline: Model Definition, Pipeline: Workflow
Aggregator. See `jenkins/plugins.txt` for the exact, versioned list.

No Jira plugin: Jenkins makes no Jira write in any mode — `core`'s outbound
writer does, through v5.1's client (`canonical-delivery-state.md` REQ-06).

---

## 3. Credentials

Injected automatically via JCasC (`jenkins/jenkins.yaml`) from environment variables in `~/vertair/.env`. No manual Jenkins UI step needed.

| Credential ID | Env var | Purpose |
|---|---|---|
| `github-token` | `GITHUB_TOKEN` | PR auto-merge (`gh pr merge`), release/prod PRs; git clone, push and tag in the release jobs' own workspace |
| `github-api-token` | `GITHUB_TOKEN` | Same PAT, bound as Secret Text: the classic GitHub plugin's webhook/status-check management only accepts that credential kind, not Username/Password (`jenkins.yaml`'s `gitHubPluginConfig`) |
| `deploy-ssh-key` | `DEPLOY_SSH_KEY_FILE` (a path) | The Beta and Prod deploy key, an "SSH Username with private key" credential. JCasC reads it from `/run/vertair/deploy/ssh-key`, where `jenkins/docker-compose.yml` mounts the file the variable names. Every deploy `ssh` step binds it with `sshUserPrivateKey` |

#### How the deploy key reaches Jenkins

The operator provides the deploy key by running `scripts/setup-beta-vm.sh` (`docs/ClaudeInstructions.md` Phase 2.5). Nobody pastes a key into Jenkins' UI or into `.env`.

- **The key.** The script generates a dedicated keypair at `~/.ssh/beta-deploy-jenkins` (or the path `DEPLOY_KEY` names), unless one already exists there. It installs the public half in `beta-deploy`'s `authorized_keys` on the Beta VM, behind the `command=` forced command, and makes the private half readable by the group that owns the Docker socket. Jenkins runs as `jenkins` in its container, a member of that group (`jenkins/docker-entrypoint.sh`), so it can read the key through the mount.
- **The host key.** The script reads the Beta VM's SSH host keys over its own admin connection and records them in `deploy-known-hosts` beside `~/vertair/.env` (or the path `DEPLOY_KNOWN_HOSTS` names). Lines for other hosts in that file are kept.
- **Registration.** The script sets `DEPLOY_SSH_KEY_FILE` and `DEPLOY_KNOWN_HOSTS_FILE` in `~/vertair/.env`. `jenkins/docker-compose.yml` mounts the two files at `/run/vertair/deploy/ssh-key` and `/run/vertair/deploy/known_hosts`, and JCasC creates `deploy-ssh-key` from the first when Jenkins starts. If Jenkins is already running, the script recreates its container; otherwise `scripts/init-jenkins.sh` picks the variables up.
- **Use.** Every Beta and Prod `ssh` step runs inside `withCredentials([sshUserPrivateKey(credentialsId: 'deploy-ssh-key', keyFileVariable: 'DEPLOY_KEY')])` as `ssh -i "$DEPLOY_KEY" -o IdentitiesOnly=yes -o BatchMode=yes -o StrictHostKeyChecking=yes -o UserKnownHostsFile=/run/vertair/deploy/known_hosts`. An unknown or changed host key fails the step rather than being accepted. The steps are `release-candidate`'s preview deploy, `production-promote`'s Prod deploy and preview teardown, `release-preview-teardown`'s preview teardown, and the Beta deploy in `setup/Jenkinsfile.template`.
- **Prod.** No script provisions a Prod VM yet. The Prod deploy uses the same key: install the public half (`~/.ssh/beta-deploy-jenkins.pub`) in `prod-deploy`'s `authorized_keys` behind the same forced command, and append the Prod VM's host key lines, each starting with `PROD_VM_HOST`'s value, to the deploy known_hosts file.
- **Unset.** With neither variable set, both mounts are `/dev/null`: Jenkins starts, and every deploy `ssh` step fails on the host key check.

To replace the deploy key, remove both halves, re-run `scripts/setup-beta-vm.sh`, and remove the old public key from `beta-deploy`'s `authorized_keys` on the Beta VM.

To rotate a credential: update the value in `~/vertair/.env`, then recreate the container from the sourced `.env`:
```bash
(set -o allexport; source ~/vertair/.env; set +o allexport
 docker compose -f ~/vertair/jenkins/docker-compose.yml up -d --force-recreate)
```
`restart` is not enough: it keeps the container's existing environment, so a
changed value never reaches Jenkins. The compose file takes its variables from
the calling shell, as `init-jenkins.sh` does when it sources `.env` before
`up`; the subshell keeps them out of yours. Any other change to `.env` that
Jenkins reads is applied the same way.

### `GITHUB_TOKEN` combined permission requirements

One credential, several consumers — this is the authoritative combined list.
Without any one of these, the corresponding step fails silently or with a
generic permissions error, not an obvious one:

| Permission | Classic PAT scope | Fine-grained PAT permission | Needed for |
|---|---|---|---|
| Read/write commit statuses | `repo:status` | Commit statuses: Read and write | PR checks showing up at all (§2 above: the GitHub plugin). ScrumMaster also reads the status `continuous-integration/jenkins/pr-merge` with the project's own token, so that token needs at least Read |
| Merge PRs | `repo` | Pull requests: Read and write | Auto-merge to `dev`; merging the frozen `release/<sha> → prod` PR |
| Trigger workflows | `workflow` | Actions: Read and write | `gh workflow run build-desktop.yml` |
| Push tags | `repo` | Contents: Read and write | `production-promote` pushing the release tag: the approved `vX.Y.Z` for every project where Core records status, web and desktop alike; the next patch number for a desktop project with an external tracker |
| Repository settings | `repo` | Administration: Read and write | `scripts/init-project.sh` applying §7's branch protection and allowing auto-merge (the same token, as the project's `GH_TOKEN`) |
| Read repository metadata | `repo` | Metadata: Read | Required by GitHub for every fine-grained PAT |

`prod` branch protection (§7 below) applies its own rules regardless of token
scope: PR-only, Jenkins' identity the sole merger, no status checks
(`required_status_checks` is null; the dev pipeline already validated the SHA) — this table only covers what
Jenkins' own credential needs to act at all, not what GitHub then permits it
to do once it tries.

---

## 4. Jira Integration — retired, v5.2

**Nothing to configure here.** Through v5.1 this section documented Jenkins'
own Jira plugin, credential and connection test. `canonical-delivery-state.md`
REQ-06 retires all of it: Jenkins holds no Jira credential and writes to no
tracker in any mode. A project's Jira connection is `core`'s
`connect_jira`/`disconnect_jira` management commands (REQ-10), run in
`core`'s own environment — see `setup/JIRA_SPEC_v1.md` and
`DEVOPS_HANDBOOK_v1.md`'s Jira Integration section for that configuration;
neither is a Jenkins step.

---

## 5. GitHub Webhook (per project repo)

Registered by Jenkins, not by `scripts/init-project.sh`, which registers only
the Jira webhook. `jenkins/jenkins.yaml`'s `gitHubPluginConfig` sets
`manageHooks: true` with the `github-api-token` credential, so Jenkins' GitHub
plugin creates the repo's webhook when the project's `multibranchPipelineJob`
(added to `jenkins.yaml` by hand, `docs/ClaudeInstructions.md` §3.6) first
scans the repo. The hook points at Jenkins' public URL (`JENKINS_URL` in
`~/vertair/.env`), so that URL must be reachable from GitHub by then.

For manual registration or verification:
1. Go to repo → **Settings → Webhooks**
2. Confirm a webhook exists pointing at `<JENKINS_URL>/github-webhook/`
3. Events: **Pull requests** and **Pushes**

Repos configured:

- [ ] _(one line per project, added when its CI job is added to `jenkins.yaml`)_

---

## 6. Release Flow (dev → beta automatic, beta → prod via a Release work item)

Earlier iteration: a single `jira-done-promote` job fired on *every* Done
transition and promoted `dev → beta` per ticket. That doesn't scale — N
stories means N promotions and N approvals — so promotion is now split into
the three jobs described below (`dev → beta` automatic, `release-candidate`,
and `production-promote`), batching many tickets' work into one release
approval. There is no Jira automation rule driving any of it — ScrumMaster
calls Jenkins directly for a release in either mode, the same way, via these
different jobs: a Jira-mode release event triggers its job exactly as a
local-mode one does, naming only the canonical work-item id
(`canonical-delivery-state.md` REQ-08).

### dev → beta (automatic, with no tracker call of any kind)

Handled entirely inside each project's own per-project Jenkinsfile (see
`setup/Jenkinsfile.template`) — not by any tracker transition, and not by a
separate Jenkins job. It is two builds of that one file, because the PR
build *is* the status check that unlocks the merge, and GitHub only merges
after that build has ended:

1. **PR build** (`PR-N`): Install → Test → Build, then `gh pr merge --auto`.
   GitHub squash-merges into `dev` the moment the build's final status lands.
   Nothing beta-related happens here; the work item's status is left as it
   is.
2. **`dev` build**, triggered by the push that merge makes: delete the merged
   pull requests' branches (see below), Install → Test →
   Build on the merged tip, fast-forward `beta` to exactly that commit,
   deploy it to the Beta VM, record the deployed commit in
   `refs/vertair/beta-deployed`, then publish a canonical event naming every
   pull request promoted since the last recorded successful Beta deploy
   (found via GitHub's commit → PR association over
   `refs/vertair/beta-deployed..dev`), the deployed SHA, the build
   identifier and the Beta URL — carrying no tracker identifier.
   `core` resolves each PR to its work item, posts the Beta URL + SHA +
   build identifier as its evidence comment, and moves it to Done if it is
   a subtask of a story (its story then waits at In Review for a person),
   or to In Review otherwise, through the outbound writer for a Jira-mode project, directly otherwise
   (`canonical-delivery-state.md` REQ-01, REQ-04, REQ-05).
   The report never moves a story. When every subtask of a story is done and
   Beta runs them, ScrumMaster gives the Quality Engineer a check of the
   application at the Beta address, and only a pass moves the story to In
   Review; a project with an external tracker keeps the earlier behaviour.

Because the `dev` build works off `refs/vertair/beta-deployed..dev`, it copes
with several PRs merging before it gets an executor, with a human merging from
the GitHub UI, and with re-runs: a re-run of a commit already recorded as
deployed has nothing to promote and is a no-op.

`refs/vertair/beta-deployed` is the record of the last commit whose Beta
deploy succeeded (BF-056). It is neither a branch nor a tag, so no build,
release or cleanup acts on it.

- The deploy stage force-pushes the deployed commit to it after the deploy
  succeeds and before `beta_deployed` is published. Only this ref is forced,
  never `beta`. If that push fails, the build fails, and a rebuild deploys
  again.
- The `Resolve` stage fetches it. The promote-and-deploy stage runs when the
  tested commit differs from the recorded one, and the range of promoted
  commits starts at the recorded one.
- So a build that pushed `beta` and then failed to deploy is fixed by
  re-running it: `beta` is already at the commit, the push to it does
  nothing, and the deploy and the `beta_deployed` event both happen, naming
  the same pull requests.
- When the ref does not exist yet (the first `dev` build after a project
  adopts this template), `origin/beta` stands in for it. Any other failure to
  read it fails the build.
- The `github-token` credential must be allowed to push the ref. A
  branch-protection or ruleset rule on `refs/vertair/*` would refuse it.

#### Merged branches

The `dev` build deletes the branch of each pull request that it finds merged since the last recorded Beta deploy. Its `Delete merged branches` stage runs `jenkins/scripts/merged-branches.sh` directly after `Resolve`, so a failing test does not delay a deletion.

- **Which branches go.** Only a branch whose name starts with `feature/`, `bugfix/` or `chore/`, whose pull request merged into `dev`, and which is in this repository, not in a fork. `release/<sha>`, `dev`, `beta`, `prod` and every other name are never deleted. Neither is the branch of a pull request that was closed without merging.
- **A later push is safe.** The delete is one conditional push that names the merged head commit, so the remote refuses it when the branch has moved. The branch then stays, and the log names its present commit.
- **A later push is reported.** The commit is on no pull request that will merge, so the pipeline comments on each work item that recorded the pull request. The comment names the pull request, the branch and the commit. It moves no status and starts no agent. A `dev` build reports a branch that moved before its deletion. A build of the branch itself reports a push that came after it, in the stage `Report a late push`, which calls the same script. There is no report when an open pull request uses the branch, or when the commit is one that a pull request from the branch merged at. One commit gives one comment, however many builds find it.
- **A report that fails is only a warning too.** A pull request lookup that fails or a message that cannot be published prints a `WARN:` line. The next `dev` build that still has the merge in its range, or the next build of the branch, tries again.
- **A deletion that fails is only a warning.** A refusal, a remote that does not answer or a missing script prints a line that starts with `WARN:` and leaves the build's result alone. Every later `dev` build tries again, up to and including the one that deploys the merge to Beta. After that, the branch stays until a person removes it.
- **Branches that merged before a project had this stage stay too.** An existing project gets both stages when its own copy of `setup/Jenkinsfile.template` is updated.
- **To bring a deleted branch back,** take the pull request's number and the branch from the log line `Deleted <branch> at <commit>, merged by <url>`, then run `git fetch origin refs/pull/<n>/head && git push origin FETCH_HEAD:refs/heads/<branch>`.
- **What it needs.** The `github-token` credential's Contents: Read and write (§3), and no ruleset or branch protection that restricts deletions of `feature/*`, `bugfix/*` or `chore/*` for that token.

Leave the repository setting **Automatically delete head branches** off (§7). The pipeline does this work instead.

The Beta deploy runs `deploy.sh` on the Beta VM over the `deploy-ssh-key` credential (§3). `deploy.sh` reports success only once the app answers through Traefik, within a bounded wait, and its last line is `BETA_URL=<url>`. That URL is the Beta link the event carries: `https://<project>.<BETA_DOMAIN>` when the Beta VM's `BETA_TUNNEL_INGRESS` is `yes`, and `http://<project>.<BETA_DOMAIN>:<BETA_VM_TRAEFIK_PORT>` otherwise. The `beta_deployed` event is published only when that deploy step ran and succeeded.

Note: "deploy it to the Beta VM" above assumes a provisioned Beta VM. Per `docs/release-strategy.md`'s Beta section, a project may instead deploy that same build as a container on the Development VM as an interim/test configuration before a Beta VM exists. The deploy step's `sh` command then changes, and the replacement must also fail when the app does not answer and print `BETA_URL=<url>`. The Install → Test → Build stages and the publish step do not change.

- [ ] `setup/Jenkinsfile.template` copied into the project and its TODO
      blocks (install/test/build commands) filled in

### What a failed build tells the platform

A failed build publishes one `pipeline_retry` message. Core resolves each pull request in it to a work item. The message carries three facts about the failure and the pull requests.

| Field | What it holds | When it is there |
|---|---|---|
| `infrastructure` | `true` | A pull-request build failed outside the project's own stages |
| `head_commit` | The pull request's head commit, 40 hexadecimal characters | Beside the mark, when the commit can be read |
| `branches` | An object from each pull request's URL to its branch. `beta_deployed` carries it too | When the build knows a branch |

- **What is marked.** The build failed in `Resolve` or `Queue merge to dev`, or its checkout failed before the first stage, or it started before Jenkins last started. ScrumMaster runs such a build again and starts no agent. A failure in `Install`, `Test`, `Build` or a stage that the project added is marked only after a restart. A `dev` build is never marked.
- **An added stage must name itself.** Its first step is `script { env.CURRENT_STAGE = '<name>' }`. Without that line, the message names the stage before it.
- **The start-time file.** `jenkins/init.groovy.d/00-record-start-time.groovy` writes the time the Jenkins process started, in milliseconds, to `vertair-started-at` in the Jenkins home (`/var/jenkins_home`). It does so at every start. The build file compares that time with the build's own start. When the file is missing, no build is marked for a restart.
- **A build that never reached its failure steps.** `jenkins/init.groovy.d/pipeline-load-failure.groovy` publishes the message for it. It covers a Jenkinsfile that does not compile, which is not marked, and a pull-request build that a restart ended, which is marked. It publishes nothing for a build that a person aborted, or for a build whose console shows that the failure steps began. For each failed pull-request build, the Jenkins log has a line with the build's name that says `published pipeline_retry` or `published nothing` and why.
- **How a changed script reaches Jenkins.** The image holds the scripts of `jenkins/init.groovy.d/` under names that end in `.override`. The image's start script copies such a file over the one in the Jenkins home, without the ending, at every start. So rebuild the image and recreate the container: `docker compose -f jenkins/docker-compose.yml build`, then `(set -o allexport; source ~/vertair/.env; set +o allexport; docker compose -f jenkins/docker-compose.yml up -d)`. Without the variables of that file, Jenkins starts with empty credentials. An edit made inside the Jenkins home is lost at the next start.
- **How an existing project gets the new build file.** Its Jenkinsfile is its own copy, so bring the changes from `setup/Jenkinsfile.template` into it. Until then its failed builds send the older message, which stays valid and is not marked.

### Infrastructure failure → one more build (`pull-request-rebuild` job)

This job belongs to no release. ScrumMaster starts it when a `pipeline_retry` message is marked `infrastructure`, meaning the infrastructure failed a pull request's build, not the project (Delivery Monitoring REQ-07). `services/scrummaster/src/rebuilds.js` decides, and `triggerPullRequestRebuild` in `services/scrummaster/src/jenkins.js` sends the trigger. A pull request's head commit gets this one re-run. ScrumMaster reports a later marked message for the same head commit to `core` instead, and starts no agent for either.

- **What it does.** Its one stage, `Start the build`, finds the job to build from the failed build's address, `/<multibranch job>/PR-<n>`, and starts that build without waiting for it. It refuses an address that is not a build of the pull request the trigger names.
- **When it cannot start the build.** Its `unsuccessful` step publishes `pipeline_retry`, marked `infrastructure`, for that pull request, because the build could not be started. This also happens when a person stops the job. Both steps run `jenkins/scripts/publish-rebuild-failure.js`.
- **Its parameters.** Each comes from the trigger's body, and each is untrusted. The job passes them to the script in the environment only, never in a command.

| Parameter | Body field | What it holds |
|---|---|---|
| `PROJECT_NAME` | `projectName` | The project |
| `CHANGE_ID` | `changeId` | The pull request's number |
| `CHANGE_URL` | `changeUrl` | The pull request's address |
| `HEAD_COMMIT` | `headCommit` | The pull request's head commit, or empty |
| `FAILED_BUILD_URL` | `buildUrl` | The failed build's address, or empty |
| `FAILED_STAGE` | `failedStage` | The stage that failed, or empty |

```
POST http://<JENKINS_URL>/generic-webhook-trigger/invoke?token=pull-request-rebuild
Body: { "projectName": "hello-world", "changeId": "42", "changeUrl": "https://github.com/<owner>/hello-world/pull/42", "headCommit": "<40 hex characters>", "buildUrl": "http://<JENKINS_URL>/job/hello-world-pipeline/job/PR-42/7/", "failedStage": "Resolve" }
```

- [ ] Verify job exists: Jenkins UI → `pull-request-rebuild`

### beta → release candidate (`release-candidate` job)

This section and the next state the release flow once. Other sections link here. Everything here is for a project where Core records the status of work items itself, unless it says otherwise.

A person creates a release in Vertair's Tasks view, opens it in the work item modal and chooses "Request release". The release goes from `proposed` to `in-progress`. The request checks nothing about the queue. `core` publishes the release's `requested` event, and ScrumMaster's `handleReleaseRequested` triggers this job with the release's canonical work-item id:

```
POST http://<JENKINS_URL>/generic-webhook-trigger/invoke?token=release-candidate
Body: { "workItemId": "8c1d4a7e-3b52-4f09-9a6d-2e7f1b508c43", "projectName": "hello-world" }
```

The job's stages, in `jenkins/jenkins.yaml`:

1. **Pin candidate SHA.** `jenkins/scripts/release-cut.sh cut` pins the commit that Beta runs. It reads that commit from the ref `refs/vertair/beta-deployed`, not from the tip of `beta`. When the ref does not exist, the pin is the tip of `beta`. When the code host cannot be read, the job fails and cuts nothing. The script sends `core` the facts of the cut (`POST /admin/work-items/<id>/release-cut`): the pinned commit, the tip of `prod`, the merged pull requests between them, the version tags, a desktop project's declared version, and the text of `docs/release-definition-of-done.md` if the project has that file.
2. `core` applies the gate to what the candidate contains. An item at `in-review` blocks only when its code is in the candidate. An open story blocks when part of it is in the candidate. A candidate that holds nothing new is refused too. A `cancelled` or a deleted item does not block. `core` answers `cut`, `refused` or `not-requested`. On `refused`, `core` writes one comment on the release that names what blocks, and moves the release back to `proposed`. The person accepts or cancels what is listed, and requests the release again. On `refused` and `not-requested`, the job ends without a cut and without a failure.
3. With the cut, `core` records the candidate, its contents, the release's criteria, a draft of the release notes and a proposed version. These never change for this release, except that the person edits the notes and the version at the approval. A new candidate needs a new release.
4. **Cut release/<sha> and open the frozen PR.** `release-cut.sh open-pr` pushes `release/<candidate>` and opens the pull request into `prod`. A cut that cannot open its pull request fails.
5. **Deploy SHA-pinned preview to the Beta VM**, reusing the image already built there, without a rebuild.
6. **Trigger native validation build**, for a desktop project only (below).
7. **Report candidate back to the release.** The job reports the candidate SHA, build identifier and preview URL to `core`'s `/admin/work-items/<id>/release-candidate` endpoint, in every mode (`canonical-delivery-state.md` REQ-06). The release goes to `in-review`. When a native build ran, the report also carries its URL and status, and `core` posts a separate comment `Native build (<status>): <URL>`, keyed `release-candidate:<sha>:native-build` (release-mode-parity.md REQ-12, REQ-13).

The Quality Engineer, where the project has enabled it, checks the candidate against the release's criteria. Its verdict does not move the release.

`core` accepts the candidate report only while it holds the Release at `in-progress`, in both modes (release-mode-parity.md REQ-09). A report for a Release at any other status is refused with a 400 `VALIDATION_ERROR` before anything happens. The report call then fails the job, and the job's `post { failure }` step posts its usual `Failed to cut a release candidate` comment with the build log.

The job runs one build at a time. The cuts of two projects therefore wait for each other. A waiting build is not dropped.

**Projects with an external tracker.** The release's `requested` event is published by the webhook consumer, on the Release ticket's creation, after the canonical beta-queue query (`canonical-delivery-state.md` REQ-04, REQ-08): the gate stays at the request. The job is triggered the same way, and the pin and the limit of one build at a time apply too. In Jira mode the candidate report is one edit that pushes the three fields to the ticket.

For a desktop-lane project (detected by the presence of
`.github/workflows/build-desktop.yml` in the job's own clone of the repo — no separate
config needed), the job also dispatches `build-desktop.yml` for the pinned SHA
via `jenkins/scripts/trigger-native-build.sh` and reports the resulting build
link and status to `core`, which posts them as the separate native-build
comment (REQ-12), not inside the candidate note. See Desktop App
Support. A native build
failure never fails this job — it's supplementary to the web preview.

The preview link is not built by Jenkins. `preview-deploy.sh` on the Beta VM exits non-zero unless the preview answers through Traefik, and its last line is `PREVIEW_URL=<url>`, which the job reports: `https://rc-<sha>.<PREVIEW_DOMAIN>` when the Beta VM's `BETA_TUNNEL_INGRESS` is `yes`, and `http://rc-<sha>.<PREVIEW_DOMAIN>:<BETA_VM_TRAEFIK_PORT>` otherwise.

- [ ] Verify job exists: Jenkins UI → `release-candidate`
- [ ] `BETA_VM_HOST` set in `~/vertair/.env` and passed through
      `jenkins/docker-compose.yml`
- [ ] `PREVIEW_DOMAIN` set in `~/vertair/.env` (see `scripts/setup-cloudflare-tunnel.sh`) before `scripts/setup-beta-vm.sh` runs, which writes it to the Beta VM
- [ ] `BETA_TUNNEL_INGRESS=yes` in `~/vertair/.env` before `scripts/setup-beta-vm.sh` runs, only if a tunnel's HTTPS edge routes the preview and Beta domains to Traefik
- [ ] Beta VM remote-deploy mechanism installed and the `deploy-ssh-key` credential registered — `scripts/setup-beta-vm.sh` (§3)

The job reports candidate SHA, build identifier and preview URL to
`core`'s `/admin/work-items/<id>/release-candidate` endpoint, in every
mode (`canonical-delivery-state.md` REQ-06) — not to Jira fields Jenkins
holds itself. A Jira-mode project's `JIRA_CANDIDATE_SHA_FIELD_ID`,
`JIRA_BUILD_IDENTIFIER_FIELD_ID` and `JIRA_PREVIEW_URL_FIELD_ID` (created by
`scripts/create-release-fields.sh`) are read by `core`'s outbound writer
from `services/core/.env`, not by Jenkins; nothing passes them through
`jenkins/docker-compose.yml`.

### Release reaches `done` → production (`production-promote` job)

**The approval.** The person opens the release in the work item modal, looks at the preview, decides each criterion, edits the notes, confirms or changes the version, and approves. This moves the release to `done`. Nothing else can move a release to `done`: not the Django admin, a command, an agent or a route. A failed criterion needs a written accepted risk. A person who does not accept the release cancels it. The person can cancel a release until its merge into `prod` is recorded. For a desktop project, the person's native check of the built application comes before the approval.

**What the approval check does not protect.** The pipeline's one code host credential (`GITHUB_TOKEN`, §3) serves a project's own builds and this job alike. A project's build could therefore merge into `prod`, or push a tag, without an approval. The job's checks make sure that Vertair's own release flow ships only what a person approved. They do not guard the credential.

`core` publishes the release's `done` event, and ScrumMaster's `handleDone` triggers this job. A Story or Sub-task reaching `done` publishes no release event, so no trigger exists for it:

```
POST http://<JENKINS_URL>/generic-webhook-trigger/invoke?token=production-promote
Body: { "workItemId": "8c1d4a7e-3b52-4f09-9a6d-2e7f1b508c43", "projectName": "hello-world", "candidateSha": "abc1234..." }
```

The job's stages, in `jenkins/jenkins.yaml`:

1. **Check out the project.**
2. **Check the release.** Before it changes anything, `jenkins/scripts/release-promote.sh check` checks that: the approval exists and names the recorded candidate; the release branch and the pull request still have that candidate as their head; `prod` has not moved since the cut; a trial merge gives exactly the candidate's files; the version is above every version tag. When a check fails, the job stops before the merge and writes a comment on the release with the values that differ. The person cancels the release and requests a new one. After a temporary fault, an operator runs the job again. No person merges the pull request by hand.
3. **Merge the frozen release PR** with a merge commit (`release-promote.sh merge`), never a squash, so `prod` keeps `dev`'s history and its tree equals the candidate.
4. **Redeploy the already-built artifact to production**: the candidate's existing artifact, without a new build.
5. **Tag the release.** `jenkins/scripts/tag-release.sh` places an annotated tag with the approved version on the merge commit. Every project where Core records status gets the tag, web and desktop alike. In a desktop project, the pushed tag starts `release-desktop.yml` on GitHub, which builds from the merge commit and publishes the cross-platform GitHub Release. A failure here fails the job.
6. **Fail on a failed production deploy.** A failed deploy does not prevent the tag. The job fails here, before the teardown and the confirmation.
7. **Tear down the preview container.**
8. **Confirm on the release.**

After each of the merge, the deployment and the tag, `release-promote.sh report` reports it to `core`, which shows it on the release. A report that fails stops the job. A run that stopped part way can be run again. It continues after the last completed step and never moves a tag. The failure comment names the failed stage and quotes the reason the script left.

The job runs one build at a time, so two promotions wait for each other.

**Projects with an external tracker.** A move of the release ticket to Done starts this job, and no approval is recorded. The job ships the candidate that the trigger names, and the pull request's state decides the merge. Only a desktop project is tagged, with the next patch number as a lightweight tag on the candidate.

- [ ] Verify job exists: Jenkins UI → `production-promote`
- [ ] `PROD_VM_HOST` set in `~/vertair/.env` and passed through
      `jenkins/docker-compose.yml`
- [ ] The deploy public key installed for `prod-deploy` and the Prod VM's host key in the deploy known_hosts file (§3, "Prod")
- [ ] `prod` branch protection applied (see §7)

### Release abandoned → preview teardown (`release-preview-teardown` job)

Fired by `handleReleaseAbandoned` when a release work item reaches
`cancelled` without shipping — in Jira mode the person moves the ticket to the
`Abandoned` status, which `core` maps to `cancelled` (REQ-14). `core` maps
`cancelled` to the release event's `abandoned` kind and publishes it, and the
handler runs the job. The job tears the preview down, then closes the Release's
frozen `release/<sha>` → `prod` PR and deletes its `release/<sha>` branch
(`jenkins/scripts/close-release-pr.sh`), so neither stays mergeable. It finds the
PR by its title, `Release <work-item-id>: release/<sha>`, and leaves a merged PR
alone:

```
POST http://<JENKINS_URL>/generic-webhook-trigger/invoke?token=release-preview-teardown
Body: { "workItemId": "8c1d4a7e-3b52-4f09-9a6d-2e7f1b508c43", "projectName": "hello-world" }
```

- [ ] Verify job exists: Jenkins UI → `release-preview-teardown`

### End-to-end test

These steps run against the canonical work items in `core`. They are written
against a local-mode project; the same sequence on a Jira-mode project's
Release goes through the ticket in Jira instead of the work item modal, and through
`core`'s outbound writer (`canonical-delivery-state.md` REQ-09). A Jira-mode
Release is abandoned by moving its ticket to the `Abandoned` status, which the
provisioned workflow offers from every status; `Done` is not offered from
`Abandoned`.

- [ ] Move a Story's PR through: merge → beta auto-deploys → comment posted →
      the story check on Beta passes and moves the Story to `in-review` →
      open the Story, read each criterion with the check's verdict, and
      accept it in its acceptance view, which moves it to `done` (no
      promotion fires, and no release event is published for it)
- [ ] With a Story still `in-review` whose code Beta runs, create a release in
      the Tasks view and choose "Request release" in its work item modal →
      confirm `release-candidate` runs, `core` refuses the cut, comments on the
      release naming the Story, and moves the release back to `proposed`, and
      the build ends without a failure
- [ ] Accept that Story in its acceptance view, request the release again →
      confirm `release-candidate` cuts it, and a preview link, SHA and build
      identifier land on the release work item, which then moves to
      `in-review`
- [ ] In the release's work item modal, decide each criterion, confirm the
      version and approve → confirm the release moves to `done`,
      `production-promote` passes its checks, the frozen PR merges with a merge
      commit, production redeploys the previewed artifact, and the annotated
      version tag is on the merge commit
- [ ] Move a release work item to `cancelled` instead (in Jira mode, move its
      ticket to `Abandoned`) → confirm the `abandoned` release event fires
      `release-preview-teardown`
- [ ] For a desktop-lane project (e.g. `hello-desktop`): confirm the release
      candidate carries a separate `Native build (<status>): <URL>` comment, and that approving
      its release pushes the `vX.Y.Z` tag and produces a
      GitHub Release with Windows/macOS/Linux installers attached

---

## 7. Branch Protection (per project repo)

### `dev`

Set via **GitHub → repo → Settings → Branches → Add rule**.

| Setting | Value |
|---|---|
| Branch name pattern | `dev` |
| Require status checks to pass | ✅ |
| Status checks required | `continuous-integration/jenkins/pr-merge` |
| Require branches to be up to date | ❌ (see below) |
| Do not allow bypassing | ✅ |

This ensures Jenkins tests must pass before any PR can merge to `dev`. It is
the only required check: neither a pull request's check nor a story check by
the Quality Engineer publishes a commit status, and no branch protection
depends on their verdict, so a green build merges whatever the verdict says.
Two
details that are easy to get wrong:

- The required context must be the one a **PR** build posts,
  `continuous-integration/jenkins/pr-merge`. `continuous-integration/jenkins/branch`
  only comes from a direct build of a branch, and branch discovery excludes
  branches that have an open PR (`jenkins/jenkins.yaml`), so a PR could never
  satisfy it.
- "Require branches to be up to date" (`strict`) must be **off**. Auto-merge
  never updates a PR's branch, so with it on, the second of two queued PRs
  stalls forever once the first lands. The `dev` build re-tests the merged
  tip anyway, which is the guarantee `strict` was meant to give.
- The repo needs **Allow auto-merge** enabled (Settings → General), or
  `gh pr merge --auto` is rejected outright.
- **Automatically delete head branches** (Settings → General) must stay **off**. It would also delete `release/<sha>`, which the release jobs own, and it would delete an agent's branch before the pipeline can compare its head with the merged commit. The `dev` build deletes merged agent branches itself (§6).

```bash
gh api -X PUT repos/OWNER/REPO/branches/dev/protection \
  -F 'required_status_checks[strict]=false' \
  -F 'required_status_checks[contexts][]=continuous-integration/jenkins/pr-merge' \
  -F enforce_admins=true -F required_pull_request_reviews=null -F restrictions=null
gh api -X PATCH repos/OWNER/REPO -F allow_auto_merge=true
```

- [ ] `dev` branch protection configured
- [ ] "Automatically delete head branches" is off

### `beta`

No direct pushes — only Jenkins' `github-token` credential pushes here, and
only as a fast-forward from `dev` (see `setup/Jenkinsfile.template`).

| Setting | Value |
|---|---|
| Branch name pattern | `beta` |
| Restrict who can push | Jenkins only |
| Require linear history | ✅ |

- [ ] `beta` branch protection configured

### `prod`

The most restrictive of the three — `prod` only ever changes via the
`production-promote` job merging the frozen `release/<sha> → prod` PR, never
an arbitrary PR.

| Setting | Value |
|---|---|
| Branch name pattern | `prod` |
| Require a pull request before merging | ✅ |
| Require status checks to pass | ❌ (no status checks required; `required_status_checks` is null per `init-project.sh`) |
| Restrict who can merge | Jenkins' `github-token` identity only |
| Require branches to be up to date | ❌ (not enforced in GitHub; `required_status_checks` is null) |
| Do not allow bypassing | ✅ |

GitHub branch protection can't natively restrict merges to *one specific PR*
(only to *which accounts* may merge) — the `release/<sha>` naming convention
plus the `production-promote` job being the only caller of `gh pr merge`
against `prod` is what keeps this to exactly the frozen candidate in
practice. Configure via `gh api`, passing a real JSON body rather than
`-f`/`-F` bracket flags — `-f` sends every value as a JSON string (so
`enforce_admins=true` becomes the string `"true"`, which the API rejects),
and neither `-f` nor `-F` can express a genuinely empty array, so
`restrictions[teams][]='[]'` sends the literal string `"[]"` as a team name
instead of an empty list — both silently fail the call:

```bash
gh api repos/<org>/<repo>/branches/prod/protection -X PUT --input - <<'EOF'
{
  "required_status_checks": null,
  "required_pull_request_reviews": {"required_approving_review_count": 0},
  "enforce_admins": true,
  "restrictions": {"users": ["<jenkins-bot-github-username>"], "teams": [], "apps": []}
}
EOF
```

`./scripts/init-project.sh` applies this automatically (building the same
body with `jq -n`) — this manual form is only needed if applying protection
by hand.

- [ ] `prod` branch protection configured

---

## 8. Jenkinsfile (per project)

Each project needs a `Jenkinsfile` in its root. See handbook `## Jenkins Setup → Jenkinsfile (Per Project)` for the full template.

Projects with Jenkinsfile in place:

- [ ] `hello-world`
- [ ] _(add as created)_

---

## 9. Smoke Test

End-to-end verification after setup is complete.

- [ ] Create a test branch `feature/jenkins-smoke`
- [ ] Open a PR against `dev`
- [ ] Confirm Jenkins pipeline triggers and runs
- [ ] Confirm test pass → PR auto-merges to `dev`, `beta` fast-forwards, and the
      Beta VM redeploys automatically — no Jira transition involved
- [ ] Confirm `feature/jenkins-smoke` is gone from the repository
- [ ] Confirm the work item receives a comment with the Beta VM URL and commit SHA
- [ ] Close the work item: accept a story in the acceptance view on its card,
      or move any other item to `done` → confirm nothing fires (acceptance only)
- [ ] Create a release for this project in the Tasks view and choose "Request
      release" in its work item modal → confirm `release-candidate` fires and a
      preview link lands on it, after which it is `in-review`
- [ ] Approve the release in its work item modal → confirm `production-promote`
      fires, the frozen PR merges, production serves the previewed SHA, and the
      approved version tag is on the merge commit

---

## 10. Workspace / Docker Cache Retention (system-level, not per-project)

Two Jenkins system jobs, created automatically by Job DSL on first boot from
`jenkins/jenkins.yaml` (see §2) — not tied to any one project's Jenkinsfile,
since the surfaces they clean (`jenkins-data` workspace volume, host Docker
image/layer cache) are shared across every project's pipeline. They exist
because `buildDiscarder(logRotator(...))` (`setup/Jenkinsfile.template`)
only bounds Jenkins' own build-record history, not on-disk workspace or
Docker cache growth, and unpruned growth on those two surfaces has already
caused one hard build failure from disk exhaustion. Full detail:
[`jenkins/CACHE_RETENTION.md`](../jenkins/CACHE_RETENTION.md).

### `jenkins-cache-retention-nightly` job

Runs nightly (`cron('H 2 * * *')`, i.e. once between 2:00 and 2:59am, exact
minute hashed per job). Two stages:

1. **Prune stale workspaces** — `node /opt/vertair/jenkins/scripts/prune-workspaces.js --trigger=scheduled-workspace`. Removes a job's on-disk workspace once
   it's older than 14 days or beyond the 5 most-recently-used workspaces
   kept per job, whichever comes first.
2. **Prune Docker image/layer cache** — `node /opt/vertair/jenkins/scripts/prune-docker-cache.js --trigger=scheduled-docker`. Runs
   `docker system prune -f --filter until=72h` against the host Docker
   daemon (reached through the bind-mounted socket, `jenkins/docker-compose.yml`).

- [ ] Verify job exists: Jenkins UI → `jenkins-cache-retention-nightly`
- [ ] Trigger it once by hand and confirm the console output reports
      workspaces removed / bytes reclaimed and the Docker prune output

### `jenkins-disk-usage-sweep` job

Runs at least every 30 minutes (`cron('H/30 * * * *')`) — `node /opt/vertair/jenkins/scripts/disk-usage-sweep.js`. Checks disk usage on the
`jenkins-data` mount; if usage is at or above the 85% high watermark, it
re-invokes the same two prunes above, in a loop, until usage drops back
below the 70% low watermark or a small iteration cap is hit. This is the
mechanism that actually closes the original disk-exhaustion gap — the
nightly cadence alone can still lose that race if enough builds land
between runs.

- [ ] Verify job exists: Jenkins UI → `jenkins-disk-usage-sweep`
- [ ] A build of this job going **red** means it hit its iteration cap
      without getting back under the low watermark — operator attention
      needed (not enough prunable content to relieve pressure automatically)

### Neither job touches an in-progress build

Both jobs exclude any workspace or Docker image/layer a currently-running
build is using, regardless of age/count/threshold (`selectWorkspacesToPrune()`
in `jenkins/scripts/lib/retention-policy.js` for workspaces; Docker's own
`system prune` semantics without `-a` for images, since that never removes
anything attached to an existing container).

### Where to check current disk usage / prune history

No SSH needed:

- Each job's own Jenkins console output/build history (what was removed,
  bytes reclaimed, and — for the sweep — usage before/after each iteration).
- `/var/jenkins_home/retention/prune-history.jsonl` inside the Jenkins
  container (survives container recreation — lives on the `jenkins-data`
  volume). One JSON line per run from any of the three triggers
  (`scheduled-workspace`, `scheduled-docker`, `threshold-sweep`). Override
  the path with the `RETENTION_LOG_PATH` env var if needed.

- [ ] Confirm `prune-history.jsonl` is populated after the first nightly run

---

## Configuration Record

_Log actual values and decisions here as setup is completed._

| Item | Value | Date |
|---|---|---|
| Droplet IP | | |
| Jenkins version | | |
| GitHub org | | |
