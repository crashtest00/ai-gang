# Release Strategy

**Purpose**: Define how Vertair moves software from agent development through human testing to production.

---

## Principles

- Environments are trust and distribution boundaries, not necessarily VMs.
- Git branches and runtime environments are separate concepts (see below).
- Development is private; beta is available to testers; production is human-gated.
- CI identifies every release candidate by commit SHA and records what was deployed.
- Server artifacts should be built once and promoted rather than rebuilt separately in each environment.
- A web beta is the default acceptance surface for every product lane — mobile, web, browser extension, desktop, and low/no-frontend — with native builds as supplementary validation, not a separate track per lane.
- Native builds supplement web testing; they are required where behavior depends on the operating system, packaging, signing, updates, or native APIs.

---

## Branches vs. Environments

`dev`, `beta`, and `prod` are git branches — where code lives. The Development VM, Beta environment, and Production VM/runtime are where that code *runs*. Normally these are separate machines with separate secrets, data, and exposure; Beta may instead run as a container on the Development VM in environments where a dedicated Beta VM hasn't been provisioned yet (see Beta, below, for what that trades away). The two are related but not interchangeable: a branch can update without anything redeploying, and an environment's running build is whatever was last deployed to it, not necessarily that branch's current tip.

- Agents work on feature branches from the development VM. A feature branch does not require a permanent checkout or a dedicated VM.
- A successful PR is merged into `dev`.
- Jenkins automatically promotes that merge to `beta` and deploys the result to the Beta VM — no human step, no Jira transition required.

---

## Environments

### Development

Each project has a private development VM. It hosts Vertair, the source workspaces, agent containers, and development services. Agents implement Jira tickets on feature branches, run tests, and open pull requests from this VM.

The application itself is not publicly exposed from development. Only narrowly scoped integration endpoints, such as the authenticated Jira webhook, may be reachable through a tunnel. Redis, CI administration, development servers, workspaces, and SSH remain private or access-controlled.

### Beta

Beta is the automatic destination for code that has passed the development test and merge gates. It is exposed to authorized testers and uses separate secrets, data, domains, and external-service sandbox accounts. Beta continuously receives every successful change — there is no batching or approval step before something lands on beta.

**Container fallback on the Development VM**: where a dedicated Beta VM has not been provisioned yet, beta may instead run as a plain Docker container on the Development VM. This is an interim/test configuration, not the default — it forfeits the separate-machine isolation described above (secrets and network exposure are shared with Development instead of kept apart), so it should be replaced with a real Beta VM (see `beta-vm/README.md`) before real testers or real user data are involved. To keep that later move a non-event, the container should still listen on the same internal port (`8080`) and follow the same image-per-SHA convention `beta-vm/deploy/deploy.sh` uses, so nothing about the project's build changes when it's promoted to a real Beta VM — only where the container runs.

The form of beta depends on the product:

| Product | Primary beta surface | Additional validation |
|---|---|---|
| Web application | Web deployment on a beta VM, container, or hosting platform | Browser and integration tests |
| Server/API | Beta VM or managed runtime | API and consumer integration tests |
| Desktop (Tauri/Electron) | Web beta of the shared UI and application behavior | Periodic native builds for desktop-only behavior |
| Mobile app | Web beta when practical, plus an internal mobile build | EAS internal distribution, TestFlight, or Play internal testing |
| Browser extension | Web beta of shared UI/logic where applicable, plus a dev-mode extension build | Browser-specific manual load testing (permissions, content scripts) |
| Low/no-frontend | Beta deployment of the service to its declared beta destination (worker, cron job, CLI, headless service) | Consumer/integration tests; no UI surface required |

For Tauri and Electron, the web beta provides rapid review of layout, navigation, state, business rules, and server integration without requiring testers to install every iteration. The application should keep shared product logic behind interfaces so the web implementation can substitute for native capabilities where appropriate.

A web beta does not certify native-only behavior. Filesystem access, window management, system tray behavior, deep links, notifications, permissions, auto-update, installers, signing, and OS-specific integration must be tested in native builds before production. This validation is a human responsibility: the workflow does not include an automated native-validation gate. The person's approval of the release (see below) is the person's statement that any required native validation has been done.

Accepting an individual Story means the change is accepted on beta — full stop. A person accepts a delivered story in Vertair's acceptance view: the person opens the story, reads each criterion with the check's verdict, and accepts the story or sends it back. Acceptance moves the story to Done. It does not trigger production promotion. In a project with an external tracker, the person still moves the Story to Done in the tracker.

### Production

Production changes only after explicit human approval, batched in a release rather than per story (see Cutting and promoting a release). In a local project, the person approves the release in the work item modal of Vertair's Tasks view. In a project with an external tracker, the person moves the release ticket to Done. A production VM is required for hosted web applications, APIs, and other server components. It is not required solely because a project produces a desktop or mobile client.

Production promotion is one logical, user-visible operation started by the approved release. Underneath, Jenkins runs whichever target-specific commands the project declares:

- Web/server: reuse and deploy the already-built, SHA-pinned server image.
- Desktop: build, sign, and publish desktop artifacts.
- Mobile: select and submit the appropriate build to the app stores.
- Browser extension: package and publish the extension.
- Low/no-frontend: run the project's declared deployment/publication command.

Store submission and public release may remain separate approvals. Uploading a build for store review must not imply automatic public rollout unless the project explicitly enables that policy.

---

## Release Flow

### Per-story acceptance (continuous)

```text
Jira Story
    ↓
Private development VM — agent works on a feature branch
    ↓
Pull request into `dev` — automated tests
    ↓
Tests pass → Jenkins auto-merges to `dev`, promotes to `beta`,
              and deploys `beta` automatically to the Beta VM
    ↓
Beta VM URL, build identifier, and commit SHA posted to the ticket
    ↓
Tester reviews on the Beta VM → accepts the Story in its acceptance view
    (reads each criterion with the check's verdict), which moves it to Done
    ("accepted on beta" — does not trigger production promotion)
```

### Cutting and promoting a release (batched, deliberate)

This section states the flow of a local project, where Core records the status of work items itself. A project with an external tracker keeps the flow in [Projects with an external tracker](#projects-with-an-external-tracker).

```text
A person creates a release in the Tasks view ("New release")
    ↓
The person opens it in the work item modal and chooses "Request release":
    the release goes `proposed` → `in-progress`, and the
    `release-candidate` job starts
    ↓
The job pins the commit that Beta runs, read from the ref
    `refs/vertair/beta-deployed` (the tip of `beta` when the ref is absent)
    ↓
The job sends Core the facts of the cut; Core applies the queue gate
    to what the candidate contains and answers `cut`, `refused` or `not-requested`
    ↓ cut
Core records the candidate, its contents, the release's criteria,
    a draft of the release notes and a proposed version
    ↓
The job creates `release/<candidate>`, opens the `release/<candidate>` → `prod` PR,
    builds, deploys the private preview and reports the candidate;
    the release goes to `in-review`
    ↓
`beta` may keep advancing — the candidate does not change
    ↓
The person opens the release in the work item modal, looks at the preview,
    decides each criterion, edits the notes, confirms or changes the version
    and chooses "Approve release": the release goes to `done`
    ↓
`production-promote` checks the approval and the candidate, merges the PR,
    deploys the candidate's existing artifact and tags the merge commit
```

**The cut.** The request itself checks nothing about the queue. The `release-candidate` job pins the commit that Beta runs. It reads that commit from the ref `refs/vertair/beta-deployed`, not from the tip of `beta`. When the ref does not exist, the pin is the tip of `beta`. When the code host cannot be read, the job fails and cuts nothing. This holds for every project.

The job sends Core the facts of the cut (`POST /admin/work-items/<id>/release-cut`): the pinned commit, the tip of `prod`, the merged pull requests between them, the version tags, a desktop project's declared version, and the text of `docs/release-definition-of-done.md` if the project has that file. Core applies the queue gate (see [Clearing the queue gate](#clearing-the-queue-gate)) and answers:

- `cut`: Core records the candidate, its contents, the release's criteria, a draft of the release notes and a proposed version. These never change for this release, except that the person edits the notes and the version at the approval. A new candidate needs a new release. The job then creates the branch `release/<candidate>`, opens the pull request into `prod`, builds, deploys the preview and reports the candidate. The release goes to `in-review`. A cut that cannot open its pull request fails.
- `refused`: Core writes one comment on the release that names what blocks, and moves the release back to `proposed`. The person accepts or cancels what is listed, and requests the release again.
- `not-requested`: the release was not waiting for a cut.

On `refused` and `not-requested`, the job ends without a cut and without a failure.

The Quality Engineer, where the project has enabled it, checks the candidate against the release's criteria. Its verdict does not move the release.

**The approval.** The person opens the release in the work item modal, looks at the preview, decides each criterion, edits the notes, confirms or changes the version, and approves. This moves the release to `done`. Nothing else can move a release to `done`: not the Django admin, a command, an agent or a route. A failed criterion needs a written accepted risk. A person who does not accept the release cancels it with "Cancel release". The person can cancel a release until its merge into `prod` is recorded.

The approval check does not protect the code host credential. The pipeline's one code host credential serves a project's own builds and the `production-promote` job alike. A project's build could therefore merge into `prod`, or push a tag, without an approval. The job's checks make sure that Vertair's own release flow ships only what a person approved. They do not guard the credential.

**The production job.** `production-promote` starts when the release reaches `done`. Before it changes anything, it checks:

- the approval exists and names the recorded candidate;
- the release branch and the pull request still have that candidate as their head;
- `prod` has not moved since the cut;
- a trial merge gives exactly the candidate's files;
- the version is above every version tag.

When a check fails, the job stops before the merge and writes a comment on the release with the values that differ. The person cancels the release and requests a new one. After a temporary fault, an operator runs the job again. No person merges the pull request by hand.

Then the job merges with a merge commit, deploys the candidate's existing artifact without a new build, and places an annotated tag with the approved version on the merge commit. Every local project gets the tag, web and desktop alike. The job reports the merge, the deployment and the tag to Core, which shows them on the release. A run that stopped part way can be run again. It continues after the last completed step and never moves a tag.

Each of the two jobs runs one build at a time. The cuts of two projects therefore wait for each other, and so do two promotions.

### Clearing the queue gate

A subtask of a story moves to `done` when its pull request is deployed to `beta`. When every subtask of the story is `done` and `beta` runs them, ScrumMaster gives the Quality Engineer a story check of the application that runs on `beta`, and the story moves to `in-review` only when that check passes. It then waits there for a person.

In a local project, Core applies the gate at the cut, to what the pinned candidate contains. An item at `in-review` blocks only when its code is in the candidate. An open story blocks when part of it is in the candidate, which includes a story whose work is delivered but whose story check has not passed. A candidate that holds nothing new is refused too. A `cancelled` or a deleted item does not block. On a refusal, Core writes one comment on the release that names what blocks, and moves the release back to `proposed`. The person clears each listed item and chooses "Request release" again. Each listed item has a way out:

| Listed item | What the person does |
|---|---|
| A story at `in-review` | Opens the story's acceptance view and reads each criterion with the check's verdict. Then the person accepts the story, or sends it back and lets the rework finish. A comment and a move by hand remain a second way to send it back |
| A story delivered in part | Lets its remaining subtasks finish and accepts it. Or accepts what is delivered in two steps: moves the story by hand to `in-review`, then accepts it in the acceptance view. Or moves it to `cancelled` |
| Any other item at `in-review`, such as a delivered item with no parent | Moves it to `done` or `cancelled` |
| A story waiting for its story check (listed as `waiting for its story check`) | Lets the check finish: a pass moves the story to `in-review`. If the check ended without a verdict, runs it again by moving the check to `ready`. If the story is parked after failed checks, continues it in one of the ways its parking comment lists. Or moves the story by hand to `in-review`, then accepts it in the acceptance view, which overrides the check. Or moves it to `cancelled` |

A story at `done`, `cancelled` or `failed` is never listed. A candidate that holds nothing new has no item to clear: the person cancels the release and creates one when there is new work on Beta. The story check is a step of `core` and ScrumMaster only: it publishes no commit status, and no branch protection depends on its verdict, so a green build still merges whatever the verdict says. A project with an external tracker has no story check. Its gate stays at the request (see [Projects with an external tracker](#projects-with-an-external-tracker)). Cancelling a story does not remove its code from `beta`, and the next release carries that code.

### The local release flow

A project in local mode (the default) has no tracker. The release is a work item in Core, and the person acts in Vertair's interface: creates the release in the Tasks view, then requests, approves or cancels it in the work item modal. [Cutting and promoting a release](#cutting-and-promoting-a-release-batched-deliberate) states this flow.

An agent never requests, approves or cancels a release. No person creates, requests, approves, edits or cancels a release in the Django admin, and no person opens or merges the `prod` PR by hand.

### Projects with an external tracker

A project with an external tracker keeps its own flow, and the tracker records the status of the release ticket:

- The person creates the release ticket in the tracker. The queue gate applies at the request: `core` verifies that no story waits for acceptance and that no open story has a delivered subtask on `beta`.
- The `release-candidate` job pins the commit that Beta runs, as above, and runs one build at a time.
- The person reviews the preview and moves the release ticket to Done. That move starts `production-promote`. No approval is recorded.
- Only a desktop project is tagged: the job places the next patch number as a lightweight tag on the candidate.

---

## Artifact and Branch Behavior

- Hosted previews and production deployments reuse the already-built, SHA-pinned artifact rather than rebuilding it.
- Other targets (desktop, mobile, browser extension, low/no-frontend) operate against that same pinned commit using their own project-specific build/publish commands.
- Git branch movement (e.g., merging `release/<sha>` into `prod`) and artifact deployment are separate but coordinated actions — Jenkins performs both within the same job so what's git history and what's actually running never diverge.
- Once `release/<sha>` is cut, later changes on `beta` must not enter that frozen release; only the pinned commit ships.
- Merge method: `production-promote` merges `release/<sha>` into `prod` with a merge commit, never a squash. Before the merge, a trial merge must give exactly the candidate's files. `prod`'s tip is then a new commit, not literally the candidate SHA, but its tree equals the candidate's and `prod` keeps `dev`'s history, so the next `release/<sha> → prod` PR merges without conflict. A squash would leave `prod` with no history in common with `dev`, and every later release PR would conflict. The deployed artifact remains identified by the candidate SHA it was built and previewed from. In a local project, the annotated version tag sits on the merge commit.

---

## Desktop Release Policy

Desktop projects use two complementary validation paths:

1. **Web beta on normal changes** — automatically deploy after CI succeeds so testers can review product behavior quickly.
2. **Native beta build at defined gates** — build when a change touches native code or capabilities, before a production release, or whenever a tester explicitly requests native validation.

Every production desktop release requires native validation on each supported operating system. CI should use platform-appropriate runners for packaging, signing, and notarization. The production build must be traceable to the same accepted commit as the web beta, even when native packaging creates a separate artifact.

Native validation is a human responsibility, not an automated gate: the workflow does not verify it directly. The person's native check of the built application comes before the approval. In a local project, the approval of the release is the person's statement that required native validation has been completed. In a project with an external tracker, the move of the release ticket to Done is that statement.

The pushed version tag starts the desktop release workflow, which builds from the merge commit.

Projects may choose to create native beta builds on every merge. This is a project-level cost and speed policy, not a platform requirement.

---

## Promotion Gates

| Transition | Required gate |
|---|---|
| Feature branch → `dev` | Automated tests pass and the PR merges |
| `dev` → `beta` | Automatic on merge; no additional gate |
| Story → Done | Tester accepts the story in its acceptance view after review on beta; does not trigger promotion |
| `beta` → `release/<sha>` | Local project: Core finds nothing that blocks in the pinned candidate, and the candidate holds something new. External tracker: `beta`'s queue is clean at the request |
| `release/<sha>` → `prod` | Local project: the person approves the release in the work item modal, and `production-promote`'s checks pass. External tracker: the release ticket moves to Done. `prod` remains protected, and Jenkins merges only this frozen PR |
| Store submission → Public release | Human approval unless explicitly configured otherwise |

Production credentials must not be available to development agents. CI receives them only inside the protected production workflow after its approval gate.

---

## Project Configuration

Each project declares:

- Product targets: web, server, desktop, mobile, browser extension, low/no-frontend, or a combination
- Beta and production destinations
- Build, test, packaging, and target-specific deployment/publication commands for each declared lane
- Web compatibility strategy for desktop or mobile UI
- Changes that require a native beta build
- Supported operating systems and mobile platforms
- Branch protection and required checks on `prod`, including that Jenkins may merge only the frozen `release/<sha>` → `prod` PR after the release is approved
- Human approvers
- Store submission and public-release policy
- Rollback procedure and artifact retention period

This configuration lets a full-stack project use a development VM, beta and production backend VMs, a web beta, and native distribution channels without treating every target as another VM.
