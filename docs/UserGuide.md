# Vertair - User Guide

**Purpose**: How the Vertair platform works and how to create a new project workspace.

---

## Overview

Vertair HQ is a cloud VM that hosts isolated Docker containers — one for each project's repository. Each container has Claude Code installed and mounts the shared agent definitions from `~/vertair/setup/`. Agents run inside these containers and interact with GitHub on your behalf. They are never given a tracker: a work item reaches an agent through its prompt, and everything an agent reports goes back through ScrumMaster to the core service.

Four shared services run alongside the project containers, and platform
startup brings up all four: **Redis** (message broker), the **core
service** (the datastore and the Django admin panel you write stories in,
at `http://127.0.0.1:9100/django-admin/`, behind a login with a
password and an authenticator-app code), **ScrumMaster** (work
router), and **Memory** (keeps every agent session's record after its
container is gone). **Jenkins** (CI/CD — auto-merges to `dev` on test pass, promotes
`dev` to `beta` on every merge, and ships a release once a person approves it in
Vertair's work item modal) is a later addition an operator
sets up separately; so are Jira, Cloudflare and the Beta VM.

Each project gets:

- Its own directory under `~/vertair/projects/`
- Its own Docker container (isolated from all others)
- Access to shared agent definitions via `/agent-docs`
- Its own git checkout at `/workspace`, which agents read
- Its own `trees` directory at `/trees`: each agent that writes code works in
  its own directory there, not in `/workspace`

---

## Prerequisites

- Vertair is running. If it is not, see "Starting Vertair" below — one
  command brings the whole platform up.
- You can reach the machine it runs on (if that is a server rather than
  your own machine, e.g. `ssh vertair-cloud`).

---

## API Tokens and Access

### Jira API Token

Atlassian Cloud API tokens have **no scope selection** — they always inherit the full permissions of the account that created them. Do not use a personal account. Instead, create a dedicated service account (see `ClaudeInstructions.md` Phase 1) and generate the token from that account. The service account's project role (Member, not Admin) is what limits access, not the token itself.

### GitHub Fine-Grained PAT

Do not use classic GitHub PATs — they are poorly scoped and can grant broad access to all your repositories. Use one **fine-grained PAT**, shared by the agents, `init-project.sh` and Jenkins. It is the same token value as `GITHUB_TOKEN` in `.env.template`, because Jenkins wires a single GitHub credential, so its permissions are the union of what each needs:

1. GitHub → **Settings → Developer settings → Personal access tokens → Fine-grained tokens → Generate new token**
2. **Resource owner**: your org or personal account
3. **Repository access**: the project repository, plus every other project repository Jenkins builds, since the token is shared
4. **Permissions required**:
   - Contents: Read and Write (agents push branches; Jenkins pushes release tags)
   - Pull requests: Read and Write (agents create PRs; Jenkins merges them)
   - Commit statuses: Read and Write (Jenkins posts build results to PRs)
   - Actions: Read and Write (Jenkins triggers a desktop project's build workflow)
   - Administration: Read and Write (`init-project.sh` applies branch protection and allows auto-merge)
   - Metadata: Read (required by GitHub)

**Troubleshooting: `git push` returns 403 despite `permissions.push: true`.**
An account's collaborator/push grant and a fine-grained token's repository
allow-list are independent gates. Granting collaborator access does not add
the repository to an already-issued token's selected repositories. Check
the account's repository permission, then inspect the token actually used
by Git: its resource owner, selected repository, and Contents write permission.
Update the token's repository selection where supported; also confirm Git
and `gh` are using the intended credentials. See GitHub's
[token access and repository selection guidance](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens).

For a failing REST request, `X-Accepted-GitHub-Permissions` identifies the
endpoint's required permissions; it does **not** report the token's actual
grants or prove that its repository allow-list is correct. Compare it with
the token's settings using GitHub's
[permission reference](https://docs.github.com/en/rest/authentication/permissions-required-for-fine-grained-personal-access-tokens).
If the repository cannot be selected, check the documented fine-grained-token
limitations for outside/repository collaborators; another collaborator grant
alone will not resolve that limitation.

The same token is used by FE/BE agents (push branches + open PRs) and by Jenkins (auto-merge to `dev` on test pass). Jenkins is the merge authority for `dev` — agents never merge directly. Branch protection on `dev`, `beta`, and `prod` with **"Do not allow bypassing the above settings"** enforces the full flow: agents push feature branches → Jenkins merges to `dev` on green tests → Jenkins promotes `dev` to `beta` on every merge → a person creates a release in Vertair's Tasks view and chooses "Request release" in its work item modal, and Jenkins's `release-candidate` job pins the commit that Beta runs, opens the frozen `release/<sha>` → `prod` PR and deploys its preview → the person reviews the preview, decides each criterion and chooses "Approve release" → Jenkins's `production-promote` job checks the approval against the candidate, merges that PR, deploys `prod` and tags the merge commit with the approved version. A person who does not accept a release chooses "Cancel release". An agent never requests, approves or cancels a release, and no one does so in the Django admin. In a project with an external tracker, the person moves the release ticket to Done instead of approving, and no approval is recorded. A person never opens or merges the `prod` PR by hand. The approval check does not protect this token: the same token serves a project's own builds, so a project's build could merge into `prod`, or push a tag, without an approval. The job's checks make sure that Vertair's own release flow ships only what a person approved. [Release Strategy](release-strategy.md#cutting-and-promoting-a-release-batched-deliberate) states the whole flow.

---

## Starting Vertair

If Vertair is not running yet, this is how you start it — on your own
machine or on a server you have Docker on. One command does all of it.

### What you need first

- **Docker**, with the Compose plugin. `./scripts/install-docker.sh`
  installs both if you do not have them.
- **A Claude credential**, matching the `authMethod` you will set in
  `vertair.config.json`:
  - `api-key` — a Claude Console API key,
    <https://console.anthropic.com/settings/keys>, goes in `.env` as
    `ANTHROPIC_API_KEY`.
  - `oauth-token` — a long-lived OAuth token for a Claude subscription. Run
    `claude setup-token` once, complete the browser login it opens, and
    paste the token it prints into `.env` as `CLAUDE_CODE_OAUTH_TOKEN`.
- **`jq`**, the command-line JSON processor. The host scripts
  (`scripts/init-project.sh`, `scripts/init-jenkins.sh` and others) refuse
  to run, or fail partway, without it. `./scripts/install-docker.sh` does not
  install it: use your package manager (for example `sudo apt-get install jq`).
- **Disk space.** Plan for about **30 GB for a web project and 40 GB for a
  desktop project**, plus the operating system. These are estimates, not
  limits: they come from one desktop project's run (build cache 8.9 GB, images
  11.4 GB, `src-tauri/target` 4.4 GB, Jenkins workspaces 7.6 GB at their
  overnight peak, about 32 GB in all). The web figure drops the 4.4 GB target
  directory and the desktop toolchain's image layers (about 3.5 GB), about
  24 GB, and the disk sweep acts at 85% full
  (`jenkins/scripts/lib/retention-policy.js`), so each figure leaves that
  headroom. Projects of other sizes will differ.
- **An empty GitHub repository** for the project you want built, and a
  fine-grained PAT for it (see "GitHub Fine-Grained PAT" above). Vertair
  does not create the repository; it pushes into the one you made.

### The six steps

```bash
git clone https://github.com/vertair-ai/vertair.git ~/vertair
cd ~/vertair

cp vertair.config.template.json vertair.config.json   # then edit it
cp .env.template .env                                 # then edit it

docker compose up --exit-code-from vertair
```

`vertair.config.json` is five values — how Claude authenticates, what to
build, and where its code lives:

```json
{
  "schemaVersion": 2,
  "authMethod": "api-key",
  "project": {
    "name": "hello-world",
    "type": "web",
    "stack": "node-express"
  },
  "repository": {
    "url": "https://github.com/your-org/hello-world.git"
  }
}
```

`name` is lowercase letters, numbers and hyphens. `type` and `stack` come
from a fixed list of supported profiles — today that is `web` with
`node-express`, and startup tells you the current list if you get it
wrong. `repository.url` is that repository's plain HTTPS URL, with no
username or token in it — the PAT goes in `.env`, as `GH_TOKEN`.

`authMethod` is how Claude Code authenticates, and it is `api-key` or
`oauth-token`. It decides which credential `.env` must carry:
`api-key` requires `ANTHROPIC_API_KEY`, and `oauth-token` requires
`CLAUDE_CODE_OAUTH_TOKEN`, which you mint once with `claude setup-token`
and paste into `.env`. Startup refuses a `.env` missing the credential
your method requires, naming it. If `.env` carries both, Claude Code uses
`ANTHROPIC_API_KEY` first, so comment out the one you are not using.

To change the credential later, put the new value in `.env`. Then run the
install again: `docker compose up --exit-code-from vertair`. The install
updates the credential in the configured project only, the one
`vertair.config.json` names, and recreates that project's container so it
picks the new value up. It changes no other line of that project's `.env`,
so a project's own `GH_TOKEN` stays as it is. Any other project keeps the
old credential until you do two steps by hand:

1. Edit `projects/<name>/.env` and set the credential's line to the new
   value.
2. Run `docker compose up -d` in `projects/<name>`.

`.env` is where you put every secret. Startup copies the ones a service needs
into that service's own `.env` (and the project's), each written
owner-readable only; nothing else holds a copy.
The first section of `.env.template` is what startup needs: your Anthropic
key, the project's `GH_TOKEN`, the Django admin account you will log in
with (a password, then an authenticator-app code), and two PostgreSQL passwords and two Django secret keys you invent —
one of each for the core service, one of each for Memory
(`openssl rand -hex 24` four times). Everything below that first section
belongs to Jira, Cloudflare, Jenkins and the Beta VM, which you add later
if you want them — leave them blank.

### What happens then

`docker compose up --exit-code-from vertair` builds and starts one
container, and streams what it is doing. That container brings up the rest
— Redis, the core service, ScrumMaster, Memory, and your project's own
container — and then exits, and the command exits with the same status.
Status 0 means Vertair is up. Nothing to run in between. (The
`--exit-code-from` flag is what carries the container's status out to your
shell; plain `docker compose up` would return 0 even after a failed run.)

A first run builds five images and takes a while. Run it in the
foreground and watch; if you would rather watch from elsewhere,
`.vertair/status.json` in the checkout says which step is in progress and
how each service is doing, and `.vertair/startup.log` holds the same
step-by-step lines, tailed live into your terminal. `.vertair/agent.log`
holds everything the platform itself printed while working through those
steps.

If something goes wrong, the run stops with a nonzero status and says what
failed. Fix it and run the same command again — re-running is safe, and
picks up where it left off rather than starting a second copy of anything.

All three files stay in the checkout after the run ends, whether it
succeeded or failed, and nothing deletes them. `.vertair/startup.log` is
not the whole of what scrolled past in your terminal, though: it holds
each step's own progress lines, not the two lines printed before that
tail starts, and not the platform's own setup output while it works
through those steps — that goes to `.vertair/agent.log`, which is the
file to read when a run stops partway and you want to know what it was
doing. It can quote whatever the setup was looking at, so it is readable
only by you. A run that ends without finishing also copies that file's
last 40 lines into `.vertair/startup.log`, under the line saying it did
not complete, so one file answers the first question. Running again moves
the previous run's log, status record and `agent.log` to
`.vertair/previous/` rather than overwriting them, so you still have the
failed run to look at.

### Writing your first story

Open <http://127.0.0.1:9100/django-admin/>. It sends you to Core's login
page at `/accounts/login/`. Log in with the `VERTAIR_ADMIN_USER` and
`VERTAIR_ADMIN_PASSWORD` you put in `.env`.

Every person needs a second factor, so the first login leads to
enrolment: Core asks you to confirm your password once more, then shows a
secret and a QR code. Add the secret to an authenticator app on your phone,
type the six-digit code the app shows, and save the recovery codes Core
then displays. Each recovery code works once. From then on a login takes
the password and a current code, and until you have enrolled the admin
stays closed to you. "Accounts" below covers further people and what to do
when you are locked out.

Under **Workitems → Work items**, add a work item with your project's
name, **Type** `story`, an **Assignee agent id** of `refinement-agent`,
and **Status** `proposed`, leaving **External key** empty — it ties a work
item to an existing Jira issue, and this setup has no Jira integration
configured. Dispatch does not check it: a non-blank value on a local-mode
project's work item is accepted and simply not read — the dispatch prompt's
display line always falls back to the canonical work-item id for a project
that is not in Jira mode. Leave it blank unless you have connected this
project to Jira (`connect_jira`, canonical-delivery-state.md REQ-10). It
takes three saves: save the work item, re-open it and fill in the story fields
(Behavior, Acceptance Criteria, Constraints, Edge Cases, Out of Scope) and
save, then re-open it once more and set **Status** to `ready`. The story
fields have to be saved before the status moves, not with it.

That is the whole loop. The story is routed to the Refinement Agent, which
breaks it into subtasks for the agents your project has; each of those
runs in your project's container and opens a pull request on the
repository you named.

Nothing else is yours to do, and the work item list is where you watch it
happen. Reload it and the story's **Status** has moved from `ready` to
`in-progress` by itself — that is an agent having picked it up. Every work
item does this, the subtasks the Refinement Agent creates included, so the
list tells you at a glance which pieces are being worked on right now. A
work item still sitting at `ready` has not been picked up; open it and
read its comments, which is where anything that refused to run says why.

A comment that starts with "Held, not dispatched yet" means that the work item waits for other work: a work item that blocks it, a repair of the project's failed integration build, or work in progress on the same files. You need not do anything, because Vertair starts a held work item by itself once nothing holds it. The page `/django-admin/workitems/workitem/admission/` lists the work in flight and the work held for the project you choose, with the reasons.

### Changing your mind later

The configuration is recorded the first time it succeeds, in
`.vertair/config-identity.json`. Changing `project.name` or
`repository.url` afterwards and re-running is refused, with nothing
touched — otherwise you would quietly get a second project rather than a
renamed one. To build something else, start from a fresh checkout.

### Upgrading

Back up first. An upgrade changes both databases, and only a backup brings
back data that is lost. These commands write Core's database, its stored
files with the library, Memory's database and its session archive to the
folder you run them in. Keep that folder outside the checkout:

```bash
docker exec core-postgres sh -c 'exec pg_dump -Fc -U "$POSTGRES_USER" "$POSTGRES_DB"' > core.dump
docker exec core-api tar -C /var/lib/vertair/artifacts -cf - . > artifacts.tar
docker exec memory-postgres sh -c 'exec pg_dump -Fc -U "$POSTGRES_USER" "$POSTGRES_DB"' > memory.dump
docker exec memory-api tar -C /var/lib/vertair/memory/archive -cf - . > memory-archive.tar
```

Then pull a later version and run `docker compose up --exit-code-from
vertair` again.

One upgrade takes one more step. The version that stores each Feature
Specification's PRD needs this command run once, after the upgrade
finishes:

```bash
docker exec core-api python manage.py fill_governing_prds
```

It fills in the PRD of each specification where the PRD can be
determined. It lists the specifications that still need a PRD, with the
reason for each, so that a person can set it. It never replaces a PRD
that is already set, so running it again is safe.

To go back from that version to the one before it, undo one change to
Memory's database first, while the new version is still checked out:

```bash
docker stop memory-indexer pm-agents
docker exec memory-api python manage.py migrate index 0004
```

Then check out the earlier version and run `docker compose up
--exit-code-from vertair`. Without the `migrate`, the earlier
`memory-indexer` cannot write to the index, and it removes each changed
document from it. Core's database needs no such step: the earlier version
runs with the added column. It cannot delete a PRD that a Feature
Specification still names, or change the type of a specification that names
one.

### Upgrading an install that already has projects

Agents that write code now work in their own directory under `/trees`,
which each project's container mounts from `projects/<name>/trees`. A
project created before this change has no such mount, and a coding task
there fails with `working_tree_failed`. For each existing project:

1. Run `./scripts/init-project.sh` again for the project, from the root of
   the Vertair checkout, with exactly this command:

   ```bash
   printf '<name>\n\ny\n' | ./scripts/init-project.sh --deployment other
   ```

   The three lines are the script's three answers: the project's name, an
   empty repository URL, and `y` to confirm. The script creates
   `projects/<name>/trees` and adds the one line `- ./trees:/trees` to the
   project's `docker-compose.yml`, after the `./src:/workspace` mount, and
   changes nothing else in that file.

   The answers matter:

   - **The type is `other`, not `web`.** The type `web` copies the web
     template over the project's own files in `src`. `other` copies
     nothing. It prints that no boilerplate is defined for the target, and
     that is expected here.
   - **The repository URL is empty.** A repository URL makes the script
     commit everything in `src`, push it and set branch protection.

   The script's closing text also names a build, a remote and a push. They
   are for a new project and do not apply here. Do not run them. Then check
   that the project's own files are as they were: `git -C
   projects/<name>/src status --short` prints what it printed before you
   ran the script.
2. Recreate the project's container so it gets the new mount:
   `cd projects/<name> && docker compose up -d --force-recreate`.
3. Look for uncommitted work in `projects/<name>/src`, with `git -C
   projects/<name>/src status`. Agents no longer work there, so anything
   left uncommitted from before the upgrade is not picked up by them. Commit
   it or move it on yourself.

### Upgrading to story checks and the verifier's engine

This release adds the story check, the verifier's container engine and the
verifier's user. Upgrade Core, ScrumMaster, the runtime and the project
images first. Then, while no session runs, for each existing project:

1. Run `init-project.sh` with a configuration file and no terminal input:

   ```bash
   ./scripts/init-project.sh --config <file> < /dev/null
   ```

   The file holds the project's `name`, `type` and `stack`, the same values
   it was created with, and **no `repository`**. With a repository and a
   token, setup commits, pushes and rewrites the branch protection.

   The type `web` copies the web template into `projects/<name>/src` again,
   over files of the same name. Afterwards, check that the project's own
   files are as they were with `git -C projects/<name>/src status --short`,
   and restore what the script changed.
2. Add the lines that it prints to the project's `Dockerfile`: the user
   `verifier`, and anything else it says is missing.
3. In the project's folder, run `docker compose up -d --build`. This
   rebuilds the containers with the verifier's user, which must exist before
   ScrumMaster restarts and can start a verifier.
4. Restart ScrumMaster, and Core's `api` and `consumers`. They read the
   project list only when they start.

Once for the installation, after every part runs the new version, run
`python manage.py evaluate_story_checks` in Core. It starts the checks of
stories whose work was already delivered.

### The verifier's engine and user, and their limits

**The container engine.** Setup adds to each project a container engine
that a verifier uses to start containers. It needs:

- A 6 GB disk file for each project, in `projects/<name>/engine-disk`.
  Setup adds the engine only when 7 GB are free. An archive of the project
  can leave this folder out.
- One loop device for each project. A host has about eight unless the loop
  module's `max_loop` option is raised.
- Free host user and group numbers 300000 to 365536, in `/etc/passwd`,
  `/etc/group`, `/etc/subuid` and `/etc/subgid`.
- After each restart of the host, `docker compose up -d` in each project.

`ENGINE_BLOCK_ALSO` in the project's compose file adds networks that the
engine must not reach. If the host has a public address, name it there.
When the host cannot carry the engine, setup leaves it out with a warning
that says why, and a verifier then reports what needs a running image as
`unverifiable`.

**The verifier's user.** A verifier runs as the user `verifier`, and cannot
read a writer's environment. A project image built before this release ends
each verification with `verifier_user_unavailable` until it is rebuilt with
the lines from step 2 above. Limits:

- Files that a verifier leaves in `/tmp` stay there.
- All verifiers of a project share one user.

---

## Running Vertair behind a reverse proxy

Out of the box Core answers only on this host's loopback, at
`http://127.0.0.1:9100`, and a person on the host logs in there over plain
HTTP. To let people reach Vertair from other machines, put it behind a
reverse proxy you already run. Vertair ships no proxy and this guide does
not explain how to install or configure one, a tunnel, a VPN or a firewall.

### What Core expects from the proxy

Core assumes the proxy does these four things:

- It terminates TLS and forwards every request to Core's published port over plain HTTP.
- It passes the browser's `Host` header unchanged.
- It sets `X-Forwarded-Proto` to `https`.
- It sets `X-Forwarded-For` so that the last entry is the client's address.

### The three settings

Put these in the platform `.env` (`.env.template` describes each). Startup
copies each one that is set into `services/core/.env`, and stops before any
container starts, naming the setting, when a value is unusable.

| Setting | Example value | What it does |
|---|---|---|
| `CORE_PUBLIC_ORIGINS` | `https://vertair.example.com` | The HTTPS origins people use, comma-separated. Core trusts each one for posted forms and accepts its host name. Once it is set, the session and CSRF cookies are `Secure`, so logging in over plain HTTP on loopback no longer works on this install. |
| `CORE_TRUSTED_PROXIES` | `192.0.2.10` or `192.0.2.0/28` | The proxies' addresses or CIDR ranges, comma-separated. The word `host` means a proxy on this same host. Core believes `X-Forwarded-For` and `X-Forwarded-Proto` only from these. |
| `CORE_PUBLISH_ADDRESS` | `192.0.2.20` | One address of this host on which to publish Core's port 9100, in addition to loopback. Not a loopback address, and not `0.0.0.0` or `::`. |

Startup refuses these faults:

- a public origin that is not `https://` followed by a host and an optional port;
- `CORE_PUBLIC_ORIGINS` set while `CORE_TRUSTED_PROXIES` is empty, because every person would then share one login limit;
- a trusted proxy that is neither an address, a range nor `host` (an IPv4-mapped entry such as `::ffff:192.0.2.10` is read as its IPv4 address, and an IPv4-mapped range shorter than `/96` is refused);
- `CORE_PUBLISH_ADDRESS` set to something that is not an IP address, or to a loopback or all-interfaces address.

Core answers 400 for any host name other than `localhost`, `127.0.0.1`,
`[::1]`, `core`, `core-api` and the host of each public origin. The
published port serves only the UI's page at `/`, the login, the admin, the
library API, static files, `/health` and a person's assertion calls. Every
other path answers 404 there; the machine routes that services and agents
call are on Core's internal port, `core:9100` inside the Docker network,
which is never published.

The `CORE_PUBLISH_ADDRESS` mapping is added by platform startup. If you run
`docker compose up` by hand in `services/core`, you get only the loopback
mapping.

### Which value of `CORE_TRUSTED_PROXIES`

When the proxy's own address reaches Core unchanged, list that address (or
its range). Docker can instead present a connection that arrives through a
published port as coming from the Docker network's gateway, so that the
proxy does not match its entry. Every person would then share one login
limit. If that happens, list `host`.

Listing `host` trusts every client that reaches the published port, so this remedy is safe only when the proxy is the only client that can reach it.

Which of the two applies on your network has not been measured: the check,
from another machine and from the host itself, comes with the live campaign
of a later release (v9.3). Until then, start with the proxy's address and
change to `host` if every person shares one login limit.

### Keep the network between the proxy and Core private

Passwords, authenticator codes and session cookies reach Core over plain
HTTP. The network between the proxy and Core therefore has to be private,
and only the proxy should be able to reach the published port. Core limits
failed logins to 5 per client address in 300 seconds, but a client that
keeps failing from one address is stopped only by keeping it off the
published port.

### Accounts

**Create a user.** Log in to the admin as an administrator and open
**Authentication and Authorization → Users → Add user**. Set a username and
a password, then on the next page tick **Staff status** to let that person
into the admin and grant the permissions they need. Core has no signup,
email or password-reset page: an operator creates users and resets
passwords.

**Let a person accept stories.** Only an active member of the group
`assignable-users` can accept a finished story or send it back. The
account that startup creates is not in the group, and an administrator
needs the group too. To add an account, open it under **Authentication and
Authorization → Users** in the admin, and add `assignable-users` under
**Groups**. A person who is not an administrator also needs the permission
**Artifacts | artifact | Can change artifact** (`artifacts.change_artifact`)
under **User permissions**. That is the only permission the check asks
for. Keep every account that an agent session uses out of the group.

**Enrol.** A new person's first login leads to enrolment, as described under
"Writing your first story". The password alone leaves the admin closed.

**Regain access from the host.** An operator with root on Core's host can
always recover an administrator's access without the login page, the
second factor or the login limit. Run each command in the `core-api`
container:

```bash
# Set a new password (asks for it at the terminal)
docker exec -it core-api python manage.py changepassword <username>

# Create another administrator
docker exec -it core-api python manage.py createsuperuser

# The person lost their phone: remove their authenticator and recovery
# codes and end their sessions; they enrol again at their next login
docker exec core-api python manage.py clear_second_factor <username>

# A client address is at the login limit: clear its count so it can log in at once
docker exec core-api python manage.py clear_login_limit <address>
```

`clear_second_factor` exits non-zero for an unknown username, and
`clear_login_limit` exits non-zero for a value that is not an IP address.
Without `clear_login_limit`, the limit clears by itself after five minutes.

---

## Creating a New Project

*Platform startup already creates the project your `vertair.config.json`
names — you do not need this section for that one. This is how to add
another project by hand to a Vertair that is already running.*

### Before you run the script

Two things must exist before `init-project.sh` can finish:

1. **Memory's shared harness volume**, `vertair-harness` — platform startup creates it; by hand, see `docs/ClaudeInstructions.md` "2.6 Memory". The script checks for it before asking anything and refuses, naming Memory, without it.
2. **GitHub repository** — create it on GitHub first (empty is fine). The script will prompt for its HTTPS URL, your `GH_TOKEN` (fine-grained PAT — entered securely, not echoed to the terminal), and will push the initial commit automatically. No deploy key setup required.

> **A repository that already has commits must be cloned first**
>
> The script never fetches from GitHub. If `projects/<project-name>/src/.git` does not exist, it runs `git init` there, makes a fresh initial commit and pushes it. That commit shares no history with your repository, so GitHub rejects the push as non-fast-forward and the script stops with `could not push '<branch>'`.
>
> To keep the existing history, clone the repository into place before running the script:
>
> ```bash
> mkdir -p ~/vertair/projects/<project-name>
> git clone https://github.com/org/repo.git ~/vertair/projects/<project-name>/src
> ```
>
> Then check out the branch you want pushed, since the script pushes whichever branch `src/` has checked out and refuses a detached HEAD. Run the script with the same project name and the same URL. It then reports `Git repository already exists — skipping init.` and keeps your history.

### The fast path: ask Claude

The easiest way to create a new project is to ask Claude Code to do it. Claude will run `scripts/init-project.sh` on your behalf and prompt you through the steps:

> "Set up a new Vertair project called hello-world"

Claude will:

1. Prompt for the project name, Jira key, and GitHub HTTPS URL
2. Create `projects/hello-world/` with a `docker-compose.yml`, `.env` stub, and initialised git repo
3. Create the Jira project and apply all custom fields to its screens

### The manual path: run the script directly

```bash
ssh vertair-cloud
cd ~/vertair
./scripts/init-project.sh
```

The script will prompt for:

- **Project name** — lowercase letters, numbers, and hyphens (e.g. `hello-world`)
- **Jira project key** — suggested automatically, or enter your own (e.g. `HW`)
- **GitHub HTTPS URL** — e.g. `https://github.com/org/repo.git` (leave blank to skip)
- **GH_TOKEN** — fine-grained PAT (entered securely, written to `.env`; leave blank if skipping GitHub)

It creates:

- `projects/hello-world/docker-compose.yml` — pre-configured with the `vertair` network, env file, the `./src:/workspace` and `./trees:/trees` mounts, agent-docs mount (the runtime reads the module manifests under `/agent-docs/modules` to resolve its roles), and the harness mount (the project's subdirectory of Memory's shared `vertair-harness` volume at `/home/vertair/.claude/projects`, so agent sessions survive a recreate); container startup runs `gh auth setup-git` using `GH_TOKEN`
- `projects/hello-world/.env` — with `PROJECT_NAME`, `REDIS_HOST`, the Claude credential for the platform's `authMethod` (`ANTHROPIC_API_KEY` or `CLAUDE_CODE_OAUTH_TOKEN`), `GITHUB_URL`, and `GH_TOKEN`
- `projects/hello-world/trees/` — where each agent that writes code gets its own directory, owned by the owner of `src`
- `projects/hello-world/src/CLAUDE.md` — project notes stub; fill in before the first agent run
- The Jira project (company-managed Kanban) with all custom fields applied to every screen

---

## After init-project.sh

> **Manual step required — configure board columns**
>
> `init-project.sh` applies the Vertair Kanban workflow (`Backlog → Shovel Ready → In Progress → In Review → Done`, plus an `Abandoned` status in the Done category, reachable from every status) to your Jira project, but Jira's board column configuration cannot be updated via API. Without this step your board will show the wrong columns and statuses will appear unmapped.
>
> Go to your board → **Board Settings → Columns** and:
>
> - **Add** columns for **Shovel Ready** and **In Review**
> - **Add** a column for **Abandoned**, in the Done category's column or its own, so abandoned tickets are not left unmapped
> - **Remove** the default **Selected for Development** column
>
> This is a one-time step per project and takes about two minutes.

### Step 1: Add a Dockerfile

Choose the appropriate template for your tech stack:

```bash
cd ~/vertair/projects/<project-name>
cp ~/vertair/Docker\ Templates/Dockerfile-node.template ./Dockerfile
# or
cp ~/vertair/Docker\ Templates/Dockerfile-python.template ./Dockerfile
```

Customize as needed for your project's dependencies.

### Step 2: Build and start the container

```bash
docker compose build
docker compose up -d
docker ps  # verify it's running
```

### Step 3: Verify Claude Code

```bash
docker compose exec dev claude --version
docker compose exec dev ls /agent-docs  # should show binding/, commons/, modules/ and the platform files (runtime/, SCRUMMASTER_SPEC_v1.md, ...)
```

### Step 4: Start the agent runtime

The runtime listens for work from ScrumMaster and invokes Claude Code for each task. Use PM2 so it restarts reliably after crashes or dependency changes:

```bash
docker compose exec dev pm2 start tini --name subscriber --interpreter none -- -s -- node /agent-docs/runtime/main.ts
```

For quick debugging you can also run it directly:

```bash
docker compose exec dev tini -s -- node /agent-docs/runtime/main.ts &
```

---

## Import an existing folder of documents

Core's library can take in a folder of documents you already have, such as a `strategy/` folder.
The import commits the files to the library and registers each one.

The files go into a repository, and a repository belongs to the project of the same name.
So pass your project's name as `--repo`.
Without it the files go into the repository `library`, which belongs to no project.
The command then prints a line saying so, and imports anyway.

Run this in `services/core`:

```bash
cd ~/vertair/services/core
docker compose run --rm -v <absolute path>:/import:ro api python manage.py library_import --from /import --folder <folder>/ --repo <project>
```

- `<absolute path>` is the folder on the host. It is mounted read-only, for this one run only.
- `<folder>/` is where the files land inside the repository, for example `strategy/`.
- `<project>` is the name of a registered project.

The command lists every file it will register before it writes anything.
It skips symbolic links and anything under a `.git` directory.

Running it a second time on an unchanged folder changes nothing: no commit and no new record.

---

## Story checks on Beta

In a project where Vertair records status (no external tracker), a story
no longer moves to `in-review` when its subtasks are `done`. When every
subtask is `done` and Beta runs them, ScrumMaster creates a check named
`Verify story: <id>` for the Quality Engineer. The check judges the running
application at the Beta address against the story's acceptance criteria.
It uses the code of the revision that Beta runs only to read it. A pass
moves the story to `in-review`, where it waits for you to accept it.
Open the story, and its card shows the acceptance view. Read each
criterion with the check's verdict, then accept the story or send it back.
Only that acceptance moves a delivered story to `done`.
To accept, your account must be in the group `assignable-users` (see
[Accounts](#accounts)).

A failed check creates a subtask "Fix story check: <story>" for an agent,
at most two for one story. A pull request's own check works the same way:
a failure sends the pull request back to its agent, and parks it at the
limit.

Neither check publishes a commit status, and no branch protection depends
on its verdict. A green build merges whatever the verdict says.

A project with an external tracker keeps the earlier behaviour.

### Continuing a parked story

The next failed check after the second fix subtask parks the story. So does
a failure that names no failed criterion, or that no agent can be given.
The story keeps its status, and its card and its parking comment list three
ways to continue:

1. Add a subtask to the story. When it is delivered, it starts a new check.
2. Move the story by hand to `in-review`, then accept it in the
   acceptance view on its card. That overrides the check.
3. Cancel the story.

A story parked by its check has no **Resume** control. An item parked for
any other cause, such as a pull request at its limit, shows one: send a
comment first if you want to give the agent your words, then click
**Resume**.

### Running a failed check again

A check that ends without a verdict leaves one comment on the story, and
the story keeps its status. To run the check again, move the check
(`Verify story: <id>`) to `ready`. Or move the story by hand to
`in-review`, then accept it in the acceptance view on its card. That
overrides the check.

---

## Answering decisions

A decision is a question that an agent or a manager puts to a person, with numbered options.
The **Decisions** view, in the header beside **Tasks**, lists the open decisions. Open one to see its card.

Each decision has a number, shown on its card as **Decision 7**, for example.
One series of numbers covers every project. A decision keeps its number for good: an answer, a close or a new assignee does not change it.

To answer with an option:

1. Optionally write a reason in the box **Your words: a reason for the option you choose, or your own answer**.
2. Click the option. One click sends your answer, with the text in the box as its reason.

When no option fits, write your answer in the same box and click **None of these: send my own answer**.
The button stays disabled while the box is empty.

The **Outcome** part of the card then shows what became of your answer, and **Refresh** reads it again.

---

## Searching in Vertair

The **Search** button is in the header of every view, directly after the product name.
Type 2 to 200 characters and submit them.

The search finds words, not meaning.
A result holds every word you typed, in any order, and a word also matches inside a longer word.
Upper and lower case do not matter for the letters A to Z. Every other character, such as `é` or `%`, matches only itself.

This is what it searches:

| Kind of record | What is searched |
|---|---|
| Decisions and work items | The id, the external key, the name, the description, a story's fields, and the comments |
| Documents in the library's repositories | The document's id, its path, and its text, including saved changes that are not merged yet |
| Documents outside the repositories, such as uploaded files | The document's id and its file name only, not its text |

The results come in three groups: decisions, work items and documents.
A group shows its first 20 results and the number of all its matches. Add a word to narrow a long list.

The search does not cover agents' session transcripts and messages, chats, prototypes, ontology nodes, history or administration records.

---

## Connecting VS Code (Optional)

If you want to develop interactively inside the container:

1. Open VS Code on your laptop
2. `Cmd+Shift+P` → "Remote-SSH: Connect to Host" → select `vertair-cloud`
3. Open folder: `/home/vertair/vertair/projects/<project-name>`
4. Open a terminal — you're now on the HQ droplet inside the project directory

---

## Troubleshooting

**Container won't build**

```bash
docker compose build --no-cache
```

**Container exits immediately**

```bash
docker compose logs
# Verify docker-compose.yml has: command: tail -f /dev/null
```

**Agent docs not visible inside container**

```bash
docker compose exec dev ls /agent-docs
# If empty, check the volume mount in docker-compose.yml:
# - ../../setup:/agent-docs:ro
```

With no `AGENT_CHANNEL_SUFFIX` set, the container consumes every agent in the installed modules' manifests except the two PM Agents, which carry `exception`: archivist, backend, devops, frontend, quality and refinement. It reads the manifests through the agent-docs mount, and a suffix no agent owns makes it exit at start with an error naming the suffix.

**Claude Code not found inside container**

```bash
# Rebuild — Claude Code is installed at image build time
docker compose build --no-cache
docker compose up -d
```

**ScrumMaster not routing to this project**

- Confirm `PROJECT_NAME` in `.env` matches the project name recorded on the work items in `core`
- Confirm the agent runtime is running: `docker compose exec dev ps aux | grep runtime/main.ts`
- Check ScrumMaster logs: `cd ~/vertair/services/scrummaster && docker compose logs`

---

**See also**: `ClaudeInstructions.md` for full system setup (Jira, webhook, Redis, ScrumMaster, Jenkins).
