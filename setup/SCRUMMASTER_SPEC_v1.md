# Vertair - ScrumMaster Service

## Technical Specification

**Purpose**: Defines the architecture, responsibilities, and behavior of the ScrumMaster service — the exclusive communication bridge between Django/`core`'s canonical work items and the Vertair agent ecosystem.

**Date**: March 25, 2026
**Version**: 1.1
**Status**: Current — reflects implemented service

---

## Table of Contents

1. [Overview](#overview)
2. [Responsibilities](#responsibilities)
3. [Architecture](#architecture)
4. [Jira Configuration Dependencies](#jira-configuration-dependencies)
5. [Inbound Webhook Handling](#inbound-webhook-handling)
6. [Outbound Canonical Operations](#outbound-canonical-operations)
7. [Redis Message Contract](#redis-message-contract)
8. [Prompt Construction](#prompt-construction)
9. [Agent Catalog and Assignment Validation](#agent-catalog-and-assignment-validation)
10. [Deployment](#deployment)
11. [Constraints & Boundaries](#constraints--boundaries)

---

## Overview

ScrumMaster is a persistent service running on the Vertair HQ droplet. It has two jobs: listen for canonical work-item events from Django/`core` and route them to the correct agent, and listen for messages from agents and publish the canonical commands they imply back to `core`.

No agent, and no ScrumMaster module, has direct access to Jira: Django/`core` is the running platform's only Jira client (V5.1 REQ-01), and `core`'s outbound writer makes every Jira write for a Jira-mode project. ScrumMaster reads canonical work items from `core` and publishes canonical commands back to it on agents' behalf — formatting, error handling, rate limiting, and audit logging for that path live here.

ScrumMaster does not make decisions about work. It routes, fetches context, constructs prompts, and relays. The Refinement Agent makes decisions about tickets. Dev agents make decisions about code.

---

## Responsibilities

**ScrumMaster owns:**

- Reading canonical work-item context from `core` when building agent prompts
- Routing inbound events to the correct agent via Redis
- Receiving outbound messages from all agents via Redis
- Publishing the canonical commands agents' comments, field updates and subtask creation imply, to `core`, on their behalf
- Enforcing comment formatting standards before publishing a comment command
- Including the correct agent definition path in every Claude Code invocation prompt

**ScrumMaster does NOT own:**

- Ticket content decisions (Refinement Agent)
- Code (dev agents)
- Receiving or interpreting Jira webhooks, or calling the Jira API (Django/`core`, V5.1 REQ-01)
- CI/CD pipeline results (Jenkins publishes them to `core` as canonical events and writes to no tracker)
- Infrastructure (Cloud Engineering)

---

## Architecture

```
┌─────────────────────────────────────────────────────────────┐
│ Atlassian Cloud (Jira)                                      │
│  - Fires webhooks on configured field/status changes        │
│  - Receives API calls from ScrumMaster                      │
└────────────────┬────────────────────────────────────────────┘
                 │ HTTPS webhooks (inbound)
                 │ HTTPS API calls (outbound)
                 ↓
┌─────────────────────────────────────────────────────────────┐
│ HQ Droplet                                                  │
│                                                             │
│  ┌───────────────────────────────────────────────────────┐  │
│  │ ScrumMaster Service                                   │  │
│  │                                                       │  │
│  │  Webhook Receiver                                     │  │
│  │   - Validates webhook signatures                      │  │
│  │   - Durably enqueues the event to its project's       │  │
│  │     webhook Stream before responding 200               │  │
│  │                                                       │  │
│  │  Webhook Consumer                                      │  │
│  │   - Reads the webhook Stream via a consumer group      │  │
│  │   - Routes to the correct handler, exactly once per     │  │
│  │     messageId                                          │  │
│  │                                                       │  │
│  │  Context Builder                                      │  │
│  │   - Reads the full work item from core's read API      │  │
│  │   - Resolves agent definition path from registry      │  │
│  │   - Searches the item's own tree for BLOCKED markers  │  │
│  │   - Constructs Claude Code prompt                     │  │
│  │                                                       │  │
│  │  Stream Dispatcher                                     │  │
│  │   - Durably XADDs task envelopes to each project's      │  │
│  │     per-agent Stream                                   │  │
│  │                                                       │  │
│  │  Gateway Stream Consumer                                │  │
│  │   - Reads each project's gateway Stream via a consumer  │  │
│  │     group, exactly once per messageId                  │  │
│  │   - Publishes the corresponding canonical command       │  │
│  │     to core                                             │  │
│  │   - Publishes a recordA2AVerdict command to core for    │  │
│  │     each submission it handles (Durable A2A Message     │  │
│  │     Record REQ-04)                                      │  │
│  └───────────────────────────────────────────────────────┘  │
│                                                             │
│  ┌───────────────────────────────────────────────────────┐  │
│  │ Redis (Streams + consumer groups — durable, ack'd)    │  │
│  │                                                       │  │
│  │  Inbound (core -> ScrumMaster):                       │  │
│  │   vertair:workitems:{project}:events                  │  │
│  │     groups: dispatch, jira-writer,                    │  │
│  │       memory-indexer, memory-semantics-records        │  │
│  │                                                       │  │
│  │  Inbound (ScrumMaster -> agents):                     │  │
│  │   vertair:agent:{project}:{suffix}                    │  │
│  │     groups: agent-{suffix}, core-a2a-archive          │  │
│  │                                                       │  │
│  │  Outbound (agents -> ScrumMaster):                    │  │
│  │   vertair:gateway:{project}                           │  │
│  │     groups: scrummaster, core-a2a-archive             │  │
│  │                                                       │  │
│  │  Outbound (ScrumMaster -> core):                      │  │
│  │   vertair:workitems:{project}     group: core         │  │
│  │                                                       │  │
│  │  Failed messages: <source-stream>:dead                │  │
│  └───────────────────────────────────────────────────────┘  │
│                                                             │
│  ┌───────────────────────────────────────────────────────┐  │
│  │ Project Containers                                    │  │
│  │                                                       │  │
│  │  Each container runs:                                 │  │
│  │   - Claude Code (invoked by ScrumMaster prompt)       │  │
│  │   - Streams consumer (setup/runtime/main.ts), reading  │  │
│  │     its project's explicit agent Stream(s)             │  │
│  │   - /workspace (project checkout; agents read it)     │  │
│  │   - /trees (each writing agent's own directory)       │  │
│  │   - /agent-docs (agent definitions, read-only)        │  │
│  └───────────────────────────────────────────────────────┘  │
│                                                             │
└─────────────────────────────────────────────────────────────┘
```

Durable delivery, acknowledgment, retry, and dead-lettering semantics are
defined in full in Durable Agent Messaging with Redis
Streams; this document covers
what ScrumMaster does with the content of each message, not the transport
guarantees.

---

## Jira Configuration Dependencies

**ScrumMaster depends on none of this.** It operates on canonical work items and
never reads a Jira field, status or webhook (V5.1 REQ-01, REQ-04). The
configuration below is what Django/`core` needs in place before a project can
be put in Jira mode, and it is recorded here only because this document's
readers are the ones who will ask what became of it. The Jira configuration
specification beside this document on the `/agent-docs` mount is the full
configuration reference; these are prerequisites defined in PDI-8, and
creating them is nobody's job at runtime — the provisioning scripts do it.

A project exercises any of it only once the operator has put it in Jira mode with `connect_jira`.

### Custom Fields

All custom fields are instance-level resources created by `scripts/create-jira-fields.sh`, which writes the IDs it created directly into the platform `.env`, which `derive-env.sh` carries to `core`; the operator does not copy them.

**Routing and control fields:**

| Field Name | Type | Purpose |
|-----------|------|---------|
| `Agent` | Single-select | Identifies which agent owns the ticket. `core` carries its value onto the canonical work item; routing is decided from there. |
| `Blocked` | Single-select (`Yes` / null) | Set by `core`'s outbound writer when a Jira-mode work item enters `needs-clarification` or `failed` (a `cancelled` item is written as the `Abandoned` status instead), and when story intake finds a Story's required fields missing. Cleared by a human, which `core` interprets into the canonical change that triggers the unblock flow. |

**Story schema fields (all paragraph/textarea type):**

| Field Name | Required | Purpose |
|-----------|----------|---------|
| `Value Hypothesis` | No | Why this story matters |
| `Test & Measurement` | No | Success metric and threshold |
| `Behavior` | **Yes** | Declarative system behavior — drives subtask creation |
| `Acceptance Criteria` | **Yes** | Deterministic, testable conditions |
| `Constraints` | **Yes** | Limits, formats, validation rules |
| `Edge Cases` | **Yes** | Invalid input, partial failures, timeouts |
| `Out of Scope` | **Yes** | Explicitly what is NOT included |

Django/`core` validates Behavior, Acceptance Criteria, Constraints, Edge Cases, and Out of Scope on every `jira:issue_created` event (`workitems/webhook_consumer.py`'s `_handle_story_created`); the `story_intake` side effect it records from that check has no ScrumMaster consumer: `core`'s outbound writer sets the Agent field and the Blocked flag on the Jira ticket, and the acknowledgement or missing-fields comment goes through `core`'s comment path (see Inbound Webhook Handling).

### Workflow Statuses

Jira's statuses, which a Jira-mode project's mapping projects the canonical
status onto. ScrumMaster's own vocabulary is the canonical one — `backlog`,
`ready`, `in-progress`, `in-review`, `done`.

| Status         | Meaning                                                                           |
| -------------- | --------------------------------------------------------------------------------- |
| `Backlog`      | Ticket created, not yet refined                                                   |
| `Shovel Ready` | Ready for an agent to take (canonical `ready`)                                    |
| `In Progress`  | Agent actively working                                                            |
| `Blocked`      | Agent waiting for human clarification — note: also reflected in the Blocked field |
| `In Review`    | A story whose story check passed on Beta (with an external tracker: a story whose subtasks are all delivered), or any other item delivered to beta (canonical `in-review`), awaiting human review |
| `Done`         | A subtask delivered to beta (set by `core`), a delivered story that a human accepted in the acceptance view, or any other item that a human moved after review on beta |

### Story checks and pull request checks

In a project where `core` records status, a story no longer moves to
`in-review` when its children are `done`. It moves there after its story
check passes on Beta (`services/core/workitems/story_gate.py`,
`services/scrummaster/src/storyChecks.js`):

- When every child of a story is `done` and a Beta deployment contains them,
  `core` writes `work_item.story_check_due`, and ScrumMaster creates the check
  `Verify story: <id>` for the Quality Engineer. The check judges the running
  application at the Beta address that its prompt gives; the pinned commit,
  the revision Beta runs, is used only to read the code.
- A pass moves the story to `in-review` (`core`, in the transaction that
  moves the check to `done`), where it waits for a person. The person opens
  the story's acceptance view, reads each criterion with the check's
  verdict, and accepts the story or sends it back. Only that acceptance
  moves the story to `done`.
- A fail creates a subtask "Fix story check: <story>", at most two for one
  story. The next failure parks the story for a person, with a comment that
  lists the ways to continue.
- A check that ends without a verdict leaves one comment on the story. A
  person runs it again by moving the check to `ready`.
- A failed check of a pull request (`services/scrummaster/src/rework.js`)
  sends the pull request back to its agent, and parks it at the limit.
- No commit status is published, and no branch protection depends on a
  verdict: a green build merges whatever the verdict says.
- A project with an external tracker keeps the earlier behaviour.

### Webhook Triggers

ScrumMaster does not register for or receive Jira webhooks at all: Django/`core`
is the sole recipient and interpreter of every Jira webhook (`workitems/views.py`,
`workitems/webhook_consumer.py`; V5.1 REQ-01). ScrumMaster instead reacts to the
canonical work-item events `core` publishes from its own interpretation of
those webhooks (and from every other ingress — Admin Panel writes, the HTTP
API — on the same path):

| Canonical event                                      | Trigger Condition                                            | Handler                                 |
| ------------------------------------------------------ | -------------------------------------------------------------- | ---------------------------------------- |
| `work_item.created` / `work_item.status_changed`       | A work item's status reaches `ready` with an assigned agent     | Build prompt, durably dispatch to that agent's Stream |
| `work_item.jira_side_effect` (kind `blocked_cleared`)  | `core` clears a dev-agent ticket's Blocked side effect          | Search for BLOCKED marker, redispatch assigned agent |

A `work_item.jira_side_effect` of kind `story_intake` — `core`'s record of a
newly-created Story and whether its schema fields are complete — has no
ScrumMaster consumer: `core`'s outbound writer applies it to the Jira
ticket, and the acknowledgement or missing-fields comment it implies goes
through `core`'s comment path.

---

## Inbound Webhook Handling

ScrumMaster has no Jira webhook handler: every Jira webhook is received,
validated, and interpreted entirely inside Django/`core`
(`workitems/webhook_consumer.py`), including the story-readiness check
V1's Handler 1 ran here. What follows are the two canonical events `core`
publishes that ScrumMaster still acts on.

### Handler 1: Dispatch on a dispatch-eligible work item

Fired on `work_item.created` or `work_item.status_changed` for a work item
whose status is `ready` and which has an assigned agent (`dispatchConsumer.js`'s
`maybeDispatch`).

**Action:**

1. Read the full canonical work item from `core`'s read API
2. Claim the work item's arrival at `ready`, so one arrival is one dispatch
3. Prepare the dispatch (`dispatchConsumer.js`'s `prepareDispatch`, the same
   on every dispatch path; see Dispatch Preparation): look up the assigned
   agent in the module index, resolve its definition, and compare the
   versions it will run with its Task's previous dispatch
4. Construct Claude Code prompt (see Prompt Construction) from the work
   item's own canonical fields — behavior, acceptance criteria, comment
   thread, parent, external key if any — opened by the `## DISPATCH` block
5. Durably dispatch prompt to `vertair:agent:{project}:{suffix}`, with the
   effective configuration in the dispatch message's `metadata`, unless the
   admission gate holds the item (see Dispatch Preparation)
6. Log event

**A person's task.** A work item with a User Assignee (`assignee_user`, a
person's username) and no assigned agent is a person's task: nothing
dispatches it, on this handler or any other. Each event that reaches one —
created, status-changed (including the in-review → in-progress rework
trigger), a cleared block, or a pipeline retry — writes exactly one log line
naming the work item and the person's username, in place of a silent skip.
The record of the task is the item's own User Assignee and its
`assignee_user` history row in `core`. An item with both an agent and a User
Assignee dispatches to the agent as any other item does; the person is
accountable for it and finds it in their own view.

**A PM Agent task.** A work item whose current agent assignee is
`pm-drafting-agent` or `pm-adjudicating-agent` (PM Agents REQ-01) is
dispatched on this handler, and on Handler 2, the rework redispatch and the
pipeline retry, with four additions that no other agent's dispatch gets
(`dispatchConsumer.js`'s `preparePmDispatch`, called by `prepareDispatch`;
`prompt.js`):

- **Its step.** A task named `Open version` or `Open feature` whose parent is a
  `version` is an Open task (REQ-25). Any other task's step is the `type` of
  the first item above it whose type is in the step namespace
  (`urn:vertair:ontology:`). A task with no step item above it that is not an
  Open task reads no lifecycle and runs on its definition's model.
- **Its lifecycle entry** (REQ-22), read fresh from memory-api's
  `GET {MEMORY_API_URL}/lifecycle` for this dispatch and kept nowhere after it:
  an Open task gets the step list (each step's IRI, order, label, `storiesPer`
  and produced type); any other task gets its own step's produced type,
  required sections and model. It is a `## LIFECYCLE ENTRY` section of the
  prompt, after a `## TASK DESCRIPTION` section carrying the item's
  description.
- **Its model** (REQ-21, Decision 1). A step that names a model runs on it
  only when the model is listed in `RUNNABLE_MODELS`; no default is
  substituted.
- **Its open decision** (REQ-17). A task with a `records` link to another
  work item gets that item's id, summary, status, User Assignee, description
  and every comment, under `## OPEN DECISION THIS TASK RECORDS`.

A PM Agent's `## DISPATCH` block (see Dispatch Preparation) carries the
step's model as its `Model` when the step names one, and its definition's
model otherwise; the recorded configuration keeps the definition's model
reference either way (Agent Definitions REQ-07, REQ-11). The session id is
the harness's own, which the submit tool sends as `message.metadata.sessionId`.

A PM Agent task is not dispatched when the lifecycle view does not answer,
when its step is not in the loaded lifecycle, or when its step names a model
not in `RUNNABLE_MODELS`. It then gets one `[system] Not dispatched to <agent>:
<reason>` comment, keyed on the dispatch so a redelivery posts it once, and
its status is left as it is; nothing reaches an agent stream.

### Dispatch Preparation

Every dispatch — Handler 1, Handler 2, the rework redispatch and the
gateway's pipeline retry — is prepared by `dispatchConsumer.js`'s
`prepareDispatch`, before the Task is read:

1. **The agent.** The assignee is looked up in the module index. An agent no
   installed module offers is refused with "no installed module offers agent
   `<id>`" (Agent Discovery REQ-07).
2. **A PM Agent's step** (above).
3. **The definition** (`dispatchResolver.js`, Agent Definitions REQ-06 to
   REQ-12). The binding's tables are read from
   `/agent-docs/binding/tables.json` at this dispatch (an unreadable file is
   refused too, naming it). The resolver checks the
   definition against the properties the binding accepts (the
   `ACCEPTED_PROPERTIES` list in the `core` module's `define.ts`, read from
   the modules directory the registry indexes, `VERTAIR_MODULES_PATH`; when
   the file cannot be read, or exports no such list, every standard-form
   dispatch is refused, naming the file), resolves the model
   reference to a harness model, the effective skills (the definition's,
   then any on the description's first `Skills:` line) against the approved
   set (`/agent-docs/commons/skills/` and each module's `skills/`), the
   requested tools (the definition's, then each skill's `requests-tools`) and
   the grant (the requested tools the project's `tools` policy allows; all of
   them when the project has none). A term the binding cannot apply is
   refused: an unaccepted property, a tool or `requests-tools` entry with no
   row in the tool table, an unmapped model reference, an unknown or
   ambiguous skill, a `maxSteps` that is not a positive whole number, or a
   grant holding a script tool but not `run-shell`. (This binding's harness
   has a turn limit, so a valid `maxSteps` is always applied.)
4. **The versions** (REQ-07). The Task's previous record is read from
   `core`'s `GET /a2a/tasks/<task id>`; each part (the definition file, each
   instruction file, each skill) whose version changed, or that was added or
   removed, gets one `[system] Redispatched <agent> on changed versions:`
   comment. When the archive cannot be read, one comment says the versions
   could not be compared, and the dispatch still runs.

A refused dispatch gets one `[system] Not dispatched to <agent>: <reason>`
comment, keyed on the dispatch (the arrival at `ready`, the triggering
event's `messageId`, or `pipeline-retry:<id>:<build>`) so a redelivery posts
it once; its status is left as it is, and nothing reaches an agent stream.

**Admission.** The admission gate (`admission.js`, Dispatch Admission) decides whether a dispatch is sent now or held. It checks the first two cases below before the agent's definition is resolved, and the third after it. It holds the work item in three cases, checked in this order:

1. **A blocker is not `done`.** This rule applies on every dispatch path. An item at `ready` that is not in flight, and whose blocker is `cancelled` or `failed`, is not held: it moves to `needs-clarification`, with one comment that says so.
2. **A repair of a failed integration build is in flight in the project.** This rule applies only to an item that arrives at `ready`. It does not apply to the repair itself or to the repair's own subtasks.
3. **The item's agent writes files, and its declared write set overlaps that of a writer in flight.** An item that declares no files overlaps every writer. This rule does not apply to an item that is already in flight.

A held item keeps its status, and nothing reaches an agent stream. One `[system] Held, not dispatched yet:` comment gives the reasons, and a later comment is posted only when the item waits for another item that no comment has named. A hold ends without a person's action: ScrumMaster offers the project's held work again when a work item finishes, when ScrumMaster starts, and every five minutes, and each offer goes through the same checks. A hold also ends, with no dispatch, when the item leaves the status it was held in. The admin page `/django-admin/workitems/workitem/admission/?project=<name>` lists the work in flight and the work held, with the reasons. When a dispatch is admitted and sent, the gate moves the item to `in-progress`, unless the item was already in flight and not `failed`.

Every prompt opens with the resolved terms, before anything taken from a work
item and ended by the first blank line. One `Name: value` line per field;
lists are comma-separated with no spaces, and an empty list is the field's
name, a colon and a space; `Max steps` is present only when the working side
sets `maxSteps`:

```
## DISPATCH
Agent id: backend-agent
Model: <harness model the definition's reference resolves to>
Tools: read-file,edit-file,write-file,search-files,run-shell,fetch-web,search-web,a2a-submit,request-artifact
Skills: a2a-submit,comment-threads
Max steps: <n, only when set>
```

The dispatch message's `metadata.effectiveConfiguration` records the agent
id, definition and profile (`none` on a non-standard agent), the model
reference and harness model, the effective skills in order, the requested
and granted tools, the stop rules, and a version for each part, so `core`'s
archive holds it with the message.

### Handler 2: Blocked side effect cleared

Fired on a `work_item.jira_side_effect` of kind `blocked_cleared` — `core`'s
record that a dev-agent ticket's block was lifted (`dispatchConsumer.js`'s
`handleBlockedClearedSideEffect`).

**Action:**

1. Read the full canonical work item from `core`'s read API
2. Prepare the dispatch, as Handler 1 does (see Dispatch Preparation)
3. Search the work item's own working tree,
   `{PROJECTS_BASE_PATH}/{project}/trees/{encoded work item id}`, for a
   `BLOCKED {work item id}` marker, keyed on the work item's own canonical
   id, to identify the resume point. The agent wrote there, not in the
   project's checkout at `/workspace`; no other tree is searched, because a
   marker that was committed and merged is in other items' trees too
4. Construct Claude Code prompt (see Prompt Construction) including the
   comment thread and the marker's file/line, if found
5. Durably dispatch prompt to `vertair:agent:{project}:{suffix}`, unless the
   admission gate holds the item (see Dispatch Preparation). An item that was
   `failed` or not in flight then moves to `in-progress`
6. Log event

---

## Outbound Canonical Operations

ScrumMaster runs one durable Streams consumer per project on that project's gateway stream (`vertair:gateway:{project-name}`, consumer group `scrummaster`) and processes outbound messages from that project's container(s). Project identity is derived from which stream a consumer is bound to — never from message content. All messages must conform to the message contract defined below, and each is processed at most once per messageId even if redelivered.

Alongside the operations below, ScrumMaster publishes `recordA2AVerdict`
commands to `core` on the project's command stream, so the message record
holds ScrumMaster's verdict on each submission (Durable A2A Message Record
REQ-04): a verdict at each exit of `handleA2ASubmission` (`applied`, or
`refused` with a reason), an outcome after the projection, a `failed`
outcome (or a `refused`/`dead_lettered` verdict when the message had none)
from the gateway's dead-letter hook, and a `superseded` outcome, once for each message whose `failed`
outcome a controlled reopen turns `superseded`. A failed
publication of any verdict but `applied` is logged, not retried into a dead
letter. A failed `applied` publication raises, so the entry stays pending and
is redelivered, and is dead-lettered once its retries run out. The spec's table of
verdicts and outcomes is authoritative.

Nothing here writes to Jira. Each operation below resolves to a canonical
command ScrumMaster publishes to `core`, which applies it to the work item and
is the sole authority on what the item then is (V5.1 REQ-01, REQ-04).
`core`'s outbound writer mirrors what it applied onto the Jira ticket of a
project in Jira mode.

### Supported Operations

**Post Comment** — A2A operation `comment`, or any working-state submission
carrying body text and no data part.
Publishes an `appendComment` command naming the work item, the authoring agent
and the formatted body. The gateway threads the submission's `messageId`
through as the command's `sourceMessageId`, so a redelivered gateway entry
cannot double-post it — `core`'s `append_comment` holds that guard.

ScrumMaster enforces comment formatting before publishing. See Agent Comment
Standard below.

**Report Blocked** — not an operation but a submission state: `input-required`
or `auth-required`.
Publishes a `transitionStatus` command moving the work item to
`needs-clarification`, the minimum-vocabulary status meaning "blocked, needs
input", and then an `appendComment` command whose body is labelled `BLOCKED`,
or `AUTHORIZATION REQUIRED` for `auth-required`, naming the agent and its
reason. There is no Blocked-field command and no Jira field write: the block
is a canonical status plus a canonical comment.

**Reassign** — A2A operation `reassign`.
Publishes an `assign` command carrying the requested agent id, unchecked:
`core` is the only assignment validator (see Agent Catalog and Assignment
Validation). Used by the Refinement Agent to put subtasks with dev agents. An
agent `core` refuses leaves `core`'s one rejection comment on the work item,
naming the reason, the agents permitted for that project and a recovery line;
the work item keeps its status. Because the request is forwarded, its A2A
outcome reads `succeeded` either way, and the rejection comment is the record
of the refusal. A request with no `data.agentFieldValue` at all is refused
here, as a missing field (below).

**Create Subtask** — A2A operation `create_subtask`.
Publishes a `materializeDecomposition` command carrying the parent's canonical
id and a one-subtask list, the same command a full Refinement Agent
decomposition sends, with the requested agent unchecked and the requesting
work item's current agent assignee, read from `core`, as the command's
`actor` (`<agentId>:<sessionId>` for a PM Agent task; omitted when the work
item cannot be read or names no agent assignee, so `core` applies its own
default). `core` rejects a Refinement Agent batch naming a PM Agent by that
actor (PM Agents REQ-03). `core` validates the whole batch before
any write; an agent it refuses creates nothing and leaves one rejection
comment on the parent, listing the rejected subtask, the reason, the permitted
agents and a recovery line. Used by the Refinement Agent to decompose stories. The
subtask is created under the requesting Task's own work item, so it is in that
item's project by construction; the new subtask's id is recorded against the
submission's `messageId`, so a redelivery reuses it rather than creating a
second subtask. ScrumMaster does not dispatch the subtask — that follows from
its own `ready` event.

**PM Agent tasks.** A submission on a Task whose work item's current agent
assignee is a PM Agent must carry `message.metadata.sessionId`; one that does
not is refused (`invalid`) and nothing is written. Every write it makes names
`<agentId>:<sessionId>` as actor and as comment author (PM Agents REQ-19).
Six more operations are carried out for such a Task only; from any other
Task each is refused as an unsupported operation:

- **Create Work Item** — `create_work_item` (`type`, `parentId`,
  `displayName`, `status` of `proposed`, `ready` or `waiting-on-dependency`;
  optional `description`, `agentFieldValue`, `storyDetail`,
  `specificationLink`). `parentId` is optional when `type` is `story`.
  `storyDetail` is an object of the strings `behavior`, `acceptanceCriteria`,
  `constraints`, `edgeCases`, `outOfScope`, `valueHypothesis` and
  `testMeasurement`; `specificationLink` is `{ artifactId, requirementId }`.
  Publishes a `create` command carrying them; the new item's id is minted
  once per gateway message, so a redelivery creates one item (REQ-25; Story
  Foundry REQ-05, REQ-07; Shovel Ready Audit Story REQ-01).
- **Add Artifact Link** — `add_artifact_link` (`workItemId`, `artifactId`).
  Publishes an `addArtifactLink` command (REQ-25).
- **Create Person Task** — `create_person_task` (`assigneeUser`, `parentId`,
  `displayName`, `description`; optional `artifactId`,
  `recordTaskDescription`). Creates a `ready` task for that person. With
  `recordTaskDescription` it also creates a `proposed` record task for
  `pm-adjudicating-agent`, named `Record the answer: <displayName>`, and a
  `records` link from it to the person's task (REQ-12, REQ-14, REQ-17).
- **Record Decision** — `record_decision` (`record`, the decision record).
  Publishes one `recordDecision` command carrying the record's fields (REQ-15).
- **Update Open Decision** — `update_open_decision` (the text Part is the
  comment; optional `close`). Comments on the work item the Task's `records`
  link names and, with `close: true`, moves it to `done` (REQ-15, REQ-17).
- **Create Link** — `create_link` (`fromWorkItemId`, `toWorkItemId`,
  `linkType`). Publishes a `createLink` command with the PM Agent as actor;
  Core applies it once per item pair and type (Shovel Ready Audit Story
  REQ-01).

A PM Agent task that reports `completed` without a `pull-request` artifact is
moved to `done` once every child it has in `core` is `done` and every
subtask its own `create_subtask` requested is among them; otherwise it keeps
its status (REQ-24).

Every operation above is carried as a canonical A2A envelope rather
than a bare `{"type": ...}` message — see [Redis Message
Contract](#redis-message-contract) below for the full contract.

### Agent Comment Standard

Every comment command ScrumMaster publishes to `core` on behalf of an agent must follow this format:

```
[{Agent Name}] {comment body}

Reference: {file path and function/line if applicable}
Ticket: {canonical work item id}
```

The `Ticket:` line carries the work item's canonical id, in every mode — never
a tracker key (V5.1 REQ-04).

Example:

```
[Backend Agent] Uncertain which endpoint to use for doAuth() in auth.py

Reference: src/auth.py → doAuth()
Ticket: 8c1d4a7e-3b52-4f09-9a6d-2e7f1b508c43
```

ScrumMaster enforces this format. The reference field is optional: no submission path can be rejected or flagged for leaving it out. When it is absent, ScrumMaster publishes the `appendComment` command with the `Reference:` line omitted — no warning is logged.

---

## Redis Message Contract

Every message travels as a versioned transport envelope on a Redis Stream —
`schemaVersion`, `messageId`, `kind`, `project`, `taskId`/`contextId`,
`createdAt`, and a `payload` — durably appended (XADD), consumed through a
consumer group, and acknowledged only after its effect is durable. The full
envelope schema, stream/group topology, retry, dead-letter, and idempotency
rules are defined in Durable Agent Messaging with Redis
Streams. This section documents
the canonical A2A shape of `payload` for `kind: "task"` and `kind:
"gateway_operation"` — see A2A
Messaging. There is no separate
legacy `type`/`prompt` contract on this path.

`taskId` = the work item's own canonical id, in both modes; `contextId` =
its parent work item's canonical id (or its own id when there is no parent)
— minted the first time ScrumMaster sees the root work item, and shared by
every subtask created under it. A Jira issue key MAY ride along as
`metadata.externalKey` for display; no ScrumMaster module reads it to
address anything (V5.1 REQ-06, REQ-07). A Task's identity is stable for its
whole lifecycle: one work item ↔ one Task, from initial dispatch through
completion. Unblocking a ticket, a
Jenkins pipeline retry, and a human-requested rework redispatch are all
continuations of the *same* Task and context — none of them creates a new
assignment. Terminal states (`completed`, `failed`, `canceled`, `rejected`)
cannot accept further messages.

### Inbound: ScrumMaster → Agent (`vertair:agent:{project-name}:{suffix}`)

Envelope `kind: "task"`. `payload` is a single A2A Message (`role: "client"`):

```json
{
  "kind": "message",
  "messageId": "msg-<uuid>",
  "taskId": "8c1d4a7e-3b52-4f09-9a6d-2e7f1b508c43",
  "contextId": "5a9e2f61-7c84-4d13-8b0a-6f3c91d7e204",
  "role": "client",
  "referenceMessageId": "msg-<uuid-of-prior-message>",
  "parts": [ { "kind": "text", "text": "<full Claude Code prompt>" } ]
}
```

The text Part is the full Claude Code prompt for this dispatch or
continuation — ticket context, schema fields, comment thread, the Task's own
`taskId`/`contextId`/`messageId` (for the agent to echo back in its replies),
and instructions are all embedded in that prompt text. The container-side
the runtime (`setup/runtime/`) extracts the text Part(s) and pipes them to `claude --print
--dangerously-skip-permissions -` via stdin; it parses nothing else of the
message but the prompt's leading `## DISPATCH` block (see Dispatch
Preparation), which it removes and applies to the session's launch: the
agent id as `VERTAIR_AGENT_ID`, and the model, tools, skills and step limit
through the binding (`setup/binding/`). On completion, the runtime durably publishes a terminal
`task_status` envelope (`completed` or `failed`; a failed turn is not retried) back on the gateway stream; this is a
Streams-level execution-outcome signal, not agent-authored A2A content.

### Outbound: Agent → ScrumMaster (`vertair:gateway:{project-name}`)

ScrumMaster derives project identity from which stream a message arrived on,
not from any field in the payload, and cross-checks it against the Task's own
`projectName` metadata recorded at dispatch time. An agent cannot claim a
different project by writing a different value into its submission — the
stream is the authority, and an envelope whose declared project doesn't match
is rejected and dead-lettered; the gateway's dead-letter hook publishes a
`refused`/`dead_lettered` verdict for it to `core` (Durable A2A Message
Record REQ-04), and nothing is projected onto a work item.

Envelope `kind: "gateway_operation"`. `payload` is one A2A submission:

```json
{
  "state": "working | input-required | auth-required | completed",
  "message": {
    "kind": "message",
    "messageId": "msg-<uuid>",
    "taskId": "8c1d4a7e-3b52-4f09-9a6d-2e7f1b508c43",
    "contextId": "5a9e2f61-7c84-4d13-8b0a-6f3c91d7e204",
    "role": "agent",
    "referenceMessageId": "msg-<uuid-of-prior-message>",
    "metadata": { "sessionId": "<agent-session-id>" },
    "parts": [
      { "kind": "text", "text": "<human-readable content>" },
      { "kind": "data", "data": { "operation": "comment | reassign | create_subtask | create_work_item | add_artifact_link | create_person_task | record_decision | update_open_decision | create_link" } }
    ]
  },
  "artifacts": [
    {
      "kind": "artifact",
      "artifactId": "artifact-<uuid>",
      "taskId": "8c1d4a7e-3b52-4f09-9a6d-2e7f1b508c43",
      "name": "pull-request",
      "parts": [
        { "kind": "file", "file": { "name": "pull-request", "mimeType": "text/uri-list", "uri": "https://github.com/org/repo/pull/7" } },
        { "kind": "text", "text": "Implements password reset endpoint" }
      ]
    }
  ]
}
```

`artifacts` is present only alongside a `completed` submission that reports a
durable output (currently: an opened pull request). Jira identifiers and
other Vertair integration fields live in the Task's own metadata (tracked
server-side, keyed by `taskId`) — never as fields on the message or artifact
themselves.

ScrumMaster reads `state` and the message's `data` Part (if any) to decide
what to do:

| `state` | `data.operation` | Behavior |
| --- | --- | --- |
| `working` | `comment` | Post comment |
| `working` | `reassign` (`data.agentFieldValue`) | Set Agent field (forwarded to `core`, which validates it against the agent roster) |
| `working` | `create_subtask` (`data.summary`, `data.description`, `data.agentFieldValue` — required; `data.specificationLink`, `data.artifactLinks` — optional, forwarded onto the created subtask's own record unchanged) | Create subtask under the sending Task's own ticket (agent value forwarded to `core`, which validates it against the roster), then dispatch it |
| `working` | `create_work_item` (`data.type`, `data.displayName`, `data.status` of `proposed`/`ready`/`waiting-on-dependency`, and `data.parentId` unless the type is `story` — required; `data.description`, `data.agentFieldValue`, `data.storyDetail`, `data.specificationLink` — optional) | PM Agent Task only: create the work item |
| `working` | `add_artifact_link` (`data.workItemId`, `data.artifactId`) | PM Agent Task only: link the artifact to the work item |
| `working` | `create_person_task` (`data.assigneeUser`, `data.parentId`, `data.displayName`, `data.description` — required; `data.artifactId`, `data.recordTaskDescription` — optional) | PM Agent Task only: create a person's task and, with `recordTaskDescription`, its record task and `records` link |
| `working` | `record_decision` (`data.record`) | PM Agent Task only: publish the decision record |
| `working` | `update_open_decision` (text Part — required; `data.close` — optional) | PM Agent Task only: comment on the open decision the Task records and, with `close: true`, move it to `done` |
| `working` | `create_link` (`data.fromWorkItemId`, `data.toWorkItemId`, `data.linkType`) | PM Agent Task only: link the two work items |
| `working` | *(none)* | Plain progress comment (the text Part is posted as-is) |
| `working` | any other value | Refused: a comment naming the unsupported operation and the ones that are supported, and the ticket is left Blocked |
| `input-required` / `auth-required` | *(none — state carries the meaning)* | Set Blocked field + comment |
| `completed` with a `pull-request` artifact | — | Post PR-opened comment only — no transition is made here, and the log reports the status the ticket actually holds; `core` owns the transition on the deployment report: a subtask of a story moves to Done and any other item to In Review, except a story, which moves to In Review only when its story check passes on Beta |
| `completed` without an artifact | — | Post the closing comment, if any; then a PM Agent task with every child `done` moves to `done`. A subtask of a story, whatever its own type and assignee, also moves to `done`, with the reporting agent as the actor, when `core` has no `pull_request` association for it, its status stands for `ready` or `in-progress`, and every child is `done`. A story never moves to `done` here, because a person accepts it. If the item, its parent or its children cannot be read from `core`, nothing moves and the report is delivered again |
| `failed` / `canceled` / `rejected` | — | Set Blocked field + comment identifying the terminal failure |

An optional `data.reference: { "file": "...", "function": "..." }` sibling
field is read on the three submissions that consume it: a `comment` operation,
a plain progress note that sets no `data.operation`, and the `input-required` /
`auth-required` states.

A `create_subtask` request that omits `data.agentFieldValue` is not dropped.
ScrumMaster first tries to recover the id from the summary's own
`<Role>: ...` prefix, and uses it only when that prefix names exactly one
agent the project has, other than the agent that sent the request — never a
default, and never the requester itself, which would route the subtask
straight back to the agent that asked for it. If it cannot, nothing is created and
the parent ticket receives a comment naming the missing field, the requested
summary, and the project's permitted agent ids.

Every request ScrumMaster refuses to act on — a missing field or an operation
it has no handler for — also leaves the ticket Blocked (canonically, `needs-clarification`). A refused request
leaves the parent with no subtask and no reassignment, so it must not go on
reading as ready to work on, and the refusal must not leave the ticket in a
different state depending on which refusal it was. Either way the outcome is
visible: a Task with a rejected submission is recorded and logged as failed,
even when the agent's own container reports that it exited cleanly.

`materializeDecomposition`
and `pipeline_retry` (Jenkins-originated) are
separate, non-A2A payload shapes carried on this same gateway stream — the
former owns its own structured-data contract and the latter is not
agent-authored, so neither follows the A2A envelope contract described above.

---

## Prompt Construction

Every prompt ScrumMaster constructs for Claude Code invocation must include the following sections in order:

```
0. DISPATCH
   The resolved terms (see Dispatch Preparation), ended by a blank line.

1. ROLE
   "You are the {agent name}. Read your full agent definition before taking any action:
   /agent-docs/modules/{module}/{instruction file}.md"   (one line per instruction file)

2. TICKET CONTEXT
   Ticket: {canonical work item id} — {work item title}
   Parent ticket: {parent work item id}  (if subtask)

   Task dispatch only:
     ### Behavior
     {behavior field}

     ### Acceptance Criteria
     {acceptance_criteria field}

     ### Constraints
     {constraints field}

     ### Edge Cases
     {edge_cases field}

     ### Out of Scope
     {out_of_scope field}

     (Story schema fields only — present for Refinement Agent prompts.
      Dev agent prompts use the subtask description written by the Refinement Agent.)

   Unblock flow only:
     Description:
     {subtask description, or "(no description provided)"}

   Retry flow adds neither block: TICKET CONTEXT is just the ticket/parent lines.

3. COMMENT THREAD and RESUME POINT — order depends on flow; task dispatch
   renders neither RESUME POINT nor a distinct COMMENT THREAD ordering issue
   (it has no RESUME POINT at all):

   Unblock flow: COMMENT THREAD (if present), then RESUME POINT.
   Retry flow: RESUME POINT, then COMMENT THREAD (if present).

   COMMENT THREAD (if present) — the lead-in line differs by flow:
     Task dispatch:
       The following clarifications have been provided:
     Unblock and retry flows:
       The following clarifications have been provided (most recent last):
   Then, in every flow, one line per comment:
   [{timestamp}] {author}: {body}

   RESUME POINT (unblock and retry flows; task dispatch has none)
   Unblock:
     You previously stopped work on this ticket and left a BLOCKED marker.
     File: {file path}
     Line: {line number}
     Your note: {blocked marker text}
     Continue from this point using the clarification provided above.
   Retry, pipeline failure:
     The project pipeline failed on your pull request for this ticket.
     Build log: {build_url}
     Build number: {build_number}
     Diagnose the failure, fix it, and push the fix to the same branch/PR.
   Retry, human rework:
     A human reviewer requested rework after reviewing this ticket on beta.
     Read the comment thread below for the specific rework requested, address
     it, and push the fix to the same branch/PR.

4. ALLOWED AGENTS (only when the dispatch supplies an allowed-agent set,
   which task dispatches do and continuations and retries do not)
   - {agent id}: {agent card description}   (one line per permitted agent)

   Project data for delegation, rendered from the module index filtered
   to what the project enables and an installed module offers, less every
   entry marked
   `"assignableByRefinement": false` — not an instruction about messaging. The
   Refinement Agent names one of these ids as the agent a subtask is for.

5. WORK ITEM REFERENCES
   Work item id: {canonical id}
   External key: {tracker key}                            — only when set (Jira mode)
   Specification link: {artifact id} ({requirement id})   — or "none"
   Artifact links: {artifact id}, {artifact id}           — or "none"

   The work item's own references, which the agent reads to ask the librarian
   for an artifact. Vertair canonical ids and, in Jira mode only, a
   display-only tracker key — never a delivered path, and never read back by
   any ScrumMaster module (V5.1 REQ-06, REQ-07). A work item carrying neither
   specification nor artifact reference renders "none" rather than omitting
   the line (v4.1 agent-artifact-automation.md REQ-04).
```

No prompt instructs an agent how to construct a submission, and none carries
an identifier for an agent to copy into one. An agent submits through the
constructor in the agent commons, which the `a2a-submit` skill describes; the
task, the context and the chain reach it as environment variables the
runtime exports into the session (V5.0 Deterministic Gateway Message
Tooling REQ-04, Agent Commons REQ-02, REQ-03).

---

## Agent Catalog and Assignment Validation

ScrumMaster loads its roster and its projects at startup, failing fast with
one message naming every problem if either is malformed (`src/registry.js`):

- The module manifests (Agent Discovery REQ-01 to REQ-04). Each directory
  under `VERTAIR_MODULES_PATH` (default `/agent-docs/modules`, which is
  `setup/modules`) with a `package.json` is a module; a directory without one
  is skipped with one log line. Its `package.json` is its manifest: `name`
  (the packageId), `version`, `keywords` including `standardagent`,
  `standardagent.entryAgents`, and a `vertair` block with `specVersion`
  `0.2.0` and one `agents.<id>` entry per entry agent: `displayName`,
  `routing.channelSuffix`, `agentCard` and, where present,
  `"assignableByRefinement": false`, plus either `definition` (a
  module-relative TypeScript file whose `agents` export holds the agent) and
  an optional `profile`, or, for a non-standard agent, `exception`,
  `instructions`, `model`, `tools` and an optional `skills`. An agent marked
  `"assignableByRefinement": false` is left out of the Refinement Agent's
  `ALLOWED AGENTS`, though it stays in the project's effective set for every
  other purpose. The two PM Agents, `pm-drafting-agent` (stream suffix
  `pm-drafting`) and `pm-adjudicating-agent` (suffix `pm-adjudicating`),
  carry it (PM Agents REQ-01, REQ-03).
- `config/projects.json` — each project's allowed agents and its optional
  `tools` policy (Agent Definitions REQ-08). A project naming an agent no
  installed module offers still loads, with one log line per absent agent
  and project; every reader of the list skips it (Agent Discovery REQ-05).

```json
// setup/modules/core/package.json (abridged)
{
  "name": "vertair-core-agents",
  "version": "1.0.0",
  "keywords": ["standardagent"],
  "standardagent": { "entryAgents": ["backend-agent"] },
  "vertair": {
    "specVersion": "0.2.0",
    "agents": {
      "backend-agent": {
        "displayName": "Backend Agent",
        "routing": { "channelSuffix": "backend" },
        "agentCard": { "name": "Backend Agent", "description": "Implements APIs, business logic, and data persistence." },
        "definition": "definitions.ts",
        "profile": "backend"
      }
    }
  }
}
```

```json
// config/projects.json
{
  "projects": [
    { "name": "hello-world", "jiraProjectKey": "HW", "agents": ["refinement-agent", "backend-agent", "frontend-agent", "devops-agent"] }
  ]
}
```

Each manifest entry also carries a nested `agentCard` block (name, description,
version, skills, and so on) from which ScrumMaster derives an A2A AgentCard —
see `services/scrummaster/src/a2a/agentCard.js`. Registry load
fails fast if any entry cannot produce a valid AgentCard, or if a manifest or
the project configuration itself is malformed.

`core` is the only assignment validator (`services/core/workitems/assignment.py`,
reading the same manifests and project configuration). Every write that sets an assignee — the `assign`
command, item creation, a decomposition's subtasks and the admin's save — is
checked there, so ScrumMaster checks nothing: the gateway's `reassign` and
`create_subtask` forward the requested agent as they received it. ScrumMaster
still reads the module index to route a dispatch, and `src/summaryAgent.js` infers
an omitted `create_subtask` agent from the summary's `<Role>: ...` prefix,
which is inference, not validation. An invalid assignment is never silently
dropped: `core` refuses the command and leaves exactly one rejection comment
(keyed `<messageId>:rejection`, so a redelivery adds none) carrying a
`Reason:` sentence that names the requested value, `Permitted agents for this
project:` with the project's agents or `(none configured)`, and a `Recovery:`
line.

**The User Assignee.** A work item also has a second, independent assignee: a
person, `assignee_user`, read as their username or null. Only an active
member of the `assignable-users` group may be chosen; a service account is not
in that group. On `core`'s command channel:

- `assign` carries `agentId` (an agent id), `assigneeUser` (a username; `null`
  clears the User Assignee), or both. A key left out leaves that assignee as it
  is.
- `create`'s `input` carries `assigneeUser` beside `assigneeAgentId`.
- A user is refused with one of three codes: `UNKNOWN_USER` (no account by
  that username), `USER_INACTIVE` (the account is deactivated) or
  `USER_NOT_ASSIGNABLE` (active, but not in `assignable-users`). Its rejection
  comment names the group and lists no users, because every agent can read it.
- A User Assignee is set or cleared only in a project in local mode; in a
  project whose work is held in an external tracker, an `assign` naming
  `assigneeUser` is refused by the write gate and pushes nothing.

`work_item.assigned` carries `assigneeUser` and `previousUser` beside
`assigneeAgentId` and `previous`; ScrumMaster ignores that event. `GET
/work-items?assigneeUser=<username>` lists a person's items.

When a new agent type is added to the system, add it to a module under
`setup/modules/` (its `entryAgents` id, its `vertair.agents` entry including
its `agentCard`, and its definition or instruction file), and (if
applicable) the agent's id to the relevant project's entry in
`projects.json` — no ScrumMaster code changes are required. See Agent
Catalog and Assignment
Integrity for the full
contract. Provisioning and reconciling the Jira Agent field's options is the
provisioning scripts' job (`scripts/create-jira-fields.sh`,
`scripts/reconcile-agent-field.sh`); ScrumMaster runs no periodic drift audit
against Jira.

---

## Deployment

ScrumMaster runs as a persistent container on the HQ droplet alongside Jenkins and Redis.

**Directory layout:**

```
~/vertair/
├── setup/          # Modules (setup/modules), commons, the binding
├── projects/       # Project containers
├── jenkins/        # Jenkins master
└── services/
    ├── redis/          # Redis container
    └── scrummaster/    # ScrumMaster service
        ├── Dockerfile
        ├── docker-compose.yml
        ├── config/
        │   └── projects.json
        └── src/
```

**Runtime requirements:**

- Network access to Django/`core` (Docker network) — ScrumMaster's source of
  canonical work-item events and destination for canonical commands
- Network access to Redis container (Docker network)
- Read access to each project's `trees` directory (for BLOCKED marker search)
- Read access to `setup/` at `/agent-docs`: the modules, the commons skills,
  the binding's tables and the snapshot module
- No network access to Atlassian Cloud and no exposed port: Django/`core` is
  the platform's only Jira client and its only externally-reachable surface
  (V5.1 REQ-01)

**Environment variables required:**

```
REDIS_HOST           # Redis container hostname on Docker network
REDIS_PORT           # Default 6379
VERTAIR_MODULES_PATH  # Where the installed modules are; default /agent-docs/modules
PROJECTS_CONFIG_PATH  # Path to projects.json (per-project allowed agents and tool policy)
PROJECTS_BASE_PATH    # Path to ~/vertair/projects/; BLOCKED markers are searched in <project>/trees/<item>
RUNNABLE_MODELS       # Comma-separated models the agent harness can run; empty by default.
                      # A PM Agent step naming a model not listed here is not dispatched.
WORKITEM_SERVICE_URL  # core's HTTP API; default http://core:9100 (work items, A2A archive)

# Redis Streams tuning
STREAM_RETENTION_DAYS      # Default 7 — acknowledged stream history retention
DEAD_LETTER_RETENTION_DAYS # Default 30 — dead-letter entry retention
```

---

## Constraints & Boundaries

**ScrumMaster does not:**

- Make decisions about ticket content or decomposition
- Interact with GitHub or Jenkins
- Execute code or run tests
- Store persistent state beyond what Redis provides — it is stateless between webhook events
- Trust project identity claims in message payloads — project scope is derived from the Stream a message was consumed from only

**ScrumMaster assumes:**

- `core` is reachable and publishing canonical work-item events
- The module manifests and project configuration (projects.json) are accurate and up to date

ScrumMaster has no Jira prerequisite of any kind: no custom field and no
registered webhook. The instance webhook is registered on `core`, not here
(V5.1 REQ-01).

**On message delivery:**
Redis Streams durably persist every accepted message. A project container does not need to be running when ScrumMaster dispatches work — the entry waits in its stream, pending in the container's consumer group, until that container's runtime starts (or resumes after a restart) and consumes it. Redis persistence (AOF) must be enabled so this durability survives a Redis restart too — see Durable Agent Messaging with Redis Streams for retry, dead-letter, and retention behavior.

---

**Author**: Vertair Team
**Version**: 1.1
**Date**: March 25, 2026
**Status**: Current — reflects implemented service