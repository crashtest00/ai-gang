# Changing the roster: adding, retiring and renaming an agent

This document is the operator's procedure for changing which agents an install carries. The roster is whatever the module manifests under `setup/modules/` declare. Each module is a directory holding a `package.json` whose `vertair.agents` block maps an agent id to its entry (display name, `routing.channelSuffix`, agent card, definition). Nothing else lists agents: there is no central catalog.

A roster change is one module change, followed by one line per project that should use the agent, followed by restarts in a fixed order. No change to Core, to ScrumMaster or to any central list is needed.

## 1. What a roster change covers

A roster change applies to every agent whose id no core code names. Core names three ids, each for a platform behaviour and not as roster data. Retiring or renaming one of the three needs a change to core, so it is a product change released as one, and is not a roster change. Adding an agent is always a roster change.

The three ids stay platform roles that core finds by their literal ids. No manifest field marks a role. The tables below name every site, by file and id, as found at this tip.

### 1.1 `refinement-agent`

The actor that decomposes a story, the agent whose subtasks are validated as a batch, and the agent that a story created by the webhook intake is assigned to.

| File | Line | What the site does |
| --- | --- | --- |
| `services/core/workitems/materialize.py` | 159 | `REFINEMENT_AGENT_ID`, the constant for the id |
| `services/core/workitems/materialize.py` | 190 | `materialize_decomposition`'s default `actor` |
| `services/core/workitems/command_consumer.py` | 116 | The actor of a `materializeDecomposition` command that names none |
| `services/core/workitems/webhook_consumer.py` | 489 | A story created by the webhook intake is assigned to the id |
| `services/scrummaster/src/dispatchConsumer.js` | 430 | A dispatch to the id gets the full task prompt with the project's allowed-agent set |

### 1.2 `pm-drafting-agent` and `pm-adjudicating-agent`

The PM Agents' gateway and dispatch rules, and the agent responsible for every PM Agent task of the Shovel Ready Audit Story.

| File | Line | Id | What the site does |
| --- | --- | --- | --- |
| `services/scrummaster/src/registry.js` | 404 | both | `PM_AGENT_IDS`, which `isPmAgent` tests |
| `services/scrummaster/src/gateway.js` | 1439 | `pm-adjudicating-agent` | A record task the gateway creates is assigned to the id |
| `services/core/workitems/materialize.py` | 158 | both | `PM_AGENT_IDS` |
| `services/core/library/collaboration.py` | 38 | `pm-drafting-agent` | `RESPONSIBLE_AGENT` |
| `services/core/workitems/audit_story.py` | 51 | `pm-drafting-agent` | `RESPONSIBLE_AGENT`, for every PM Agent task of the audit story |

### 1.3 The one exception

`services/scrummaster/src/summaryAgent.js:36` is a comment that uses `backend-agent` as an example. It names no agent at run time.

### 1.4 The search

The list is the result of this search over the checkout, less test files. It returns 11 lines in 9 files and the one exception above.

```
git grep -nE '["'"'"'](refinement|pm-drafting|pm-adjudicating|backend|frontend|devops|desktop)-agent["'"'"']' -- services \
  | grep -vE '[Jj][Ii][Rr][Aa]|test|conftest|/migrations/|issue_library_credential|\.md:|\.json:'
```

Line numbers move as code changes. When the search returns a site this document does not list, or a listed site disappears, update the tables here in the same change.

## 2. Adding an agent

1. Add the agent's definition to a module, or add a new module directory under `setup/modules/` that carries it. A new module directory must hold a `package.json`, or both registries skip it as not a module. That `package.json` must have each of these, or ScrumMaster and Core refuse to start:
   - `name`, a non-empty string, unique among the modules (the packageId);
   - `version`, a non-empty string;
   - `keywords`, a list that includes `standardagent`;
   - `standardagent.entryAgents`, a non-empty list of agent ids, with no `standardagent.parentHooks` key;
   - `vertair.specVersion` equal to `"0.2.0"`;
   - `vertair.agents`, a non-empty object holding one entry for each id in `entryAgents` and no other entry.

   The agent's id must also be offered by no other module. A standard agent's definition is a file whose named exports are `agents` (each entry agent's id to its agent object) and `prompts` (each prompt's name to its prompt object); the agent's working side names its prompt, and `prompts` must hold it. A definition is complete when it has: model `standard`; every tool name in the harness binding's tool table requested, with `run-shell` among them whenever a script tool is requested; and the skills `a2a-submit` and `comment-threads`. The core module's `refinement` definition (`setup/modules/core/definitions.ts`) is the template. A definition with no model, or a grant that holds a script tool without `run-shell`, is refused at dispatch.
2. Add the agent's entry to that module's `package.json` under `vertair.agents.<id>`. Each entry needs `displayName` and `routing.channelSuffix` (each a non-empty string), and `agentCard` with a non-empty `name` and a non-empty `description`. `assignableByRefinement` is optional and must be `true` or `false` when present. A standard agent also needs `definition`, a module-relative path to a file that exists and that exports the agent under its id in `agents`; add `profile` where the definition has profiles, naming a profile of the agent's prompt. An entry holds either `definition` or `exception`, never both. A non-standard agent holds `exception`, `instructions`, `model` and `tools` (a list) instead of `definition`, and `skills` (a list) is optional. Also add the id to `standardagent.entryAgents`.
3. Enable the agent in each existing project that should use it: add its id to that project's `agents` list in `services/scrummaster/config/projects.json`. That is the only line outside the module. A project that does not list the agent refuses an assignment to it with `AGENT_NOT_AVAILABLE`. The list keeps its meaning: it is the record of which installed agents the project enables, and nothing enables an agent everywhere.
4. Restart in the order of section 6.

New projects need no edit. Project registration (`scripts/init-project.sh`) writes every installed agent whose manifest entry does not set `assignableByRefinement` to `false`, and the Quality Engineer Agent, read from the manifests under the checkout's `setup/modules/`, or under `VERTAIR_MODULES_PATH` when that is set. The script runs on the host, so it never falls back to `/agent-docs/modules`, a path that exists only inside a container. The two PM Agents, the Quality Engineer Agent and the Archivist Agent set that field to `false`, so Core refuses a Refinement Agent decomposition that names one of them. A new project's list names the core module's four project agents, the Quality Engineer Agent, and every later agent that does not set the field to `false`. It names neither PM Agent nor the Archivist Agent. A project enables the Archivist by adding its id to its `agents` list (step 3). A project that was registered without the Quality Engineer gets it when project setup runs again, which changes nothing else in the project's entry.

After the restarts, the agent is dispatchable: a work item assigned to it reaches a session whose `VERTAIR_AGENT_ID` is the agent's id.

## 3. Retiring an agent

1. Remove the agent's entry from its module's `package.json` and its definition from the module, or remove the module. Remove the id from `standardagent.entryAgents` as well.
2. Restart in the order of section 6.

What happens after the restarts:

| Situation | Result |
| --- | --- |
| A project's `agents` list still names the agent | The project loads. Each registry logs one line per project that names the absent agent: `[registry] agent "<id>" is absent from project "<project>": no installed module offers it` (Core) and `[registry] Agent "<id>" is absent from project "<project>": no installed module offers it` (ScrumMaster). The agent is not listed as enabled and has no stream, group or archive target |
| A new assignment names the agent | Refused with `UNKNOWN_AGENT` |
| A work item already assigned to the agent reaches `ready` | Not dispatched. A comment on the work item names the agent: `no installed module offers agent \`<id>\`.` It is refused, never skipped |

A work item keeps its assignee, and nothing reassigns it. A person reassigns each one. Work items that name the retired id are found by their assignee, as for any agent. Retirement leaves no tombstone: no list of retired agents is kept or read.

Removing the id from each project's `agents` list is optional housekeeping. It is not part of the module change and nothing requires it.

Rolling back a retirement is reverting the module change and restarting in the order of section 6.

## 4. Renaming an agent

Renaming an agent's id is retiring the old id and adding the new one, in the same module change. There is no alias from the old id to the new one.

1. In the module, change the id in the manifest entry, the definition and `standardagent.entryAgents`.
2. Restart in the order of section 6.
3. Enable the new id in each existing project that used the old one, by the line edit of section 2, step 3. Projects registered after the change get the new id without an edit.

After the restarts, the old id is treated as in section 3: logged absent where a project's list still names it, refused for new assignments, and refused for work items already assigned to it, which a person reassigns.

A change to only the display name or the agent card keeps the id. It is a manifest edit, and needs the restarts of section 6 and nothing else.

A rename that keeps the `channelSuffix` keeps the agent's stream. A rename that changes it moves the agent to a new stream, `vertair:agent:<project>:<suffix>`, whose consumer group `agent-<suffix>` ScrumMaster creates at startup. The old stream keeps its retained entries until retention trims them.

## 5. What reads the roster

Each reader loads the manifests once, at startup. A roster change therefore takes effect only after the restarts of section 6. After them, each surface below reflects an added, retired or renamed agent.

| Surface | Reader | What shows the change |
| --- | --- | --- |
| Dispatch | `services/scrummaster/src/dispatchConsumer.js` (`registry.getAgent`) | A work item assigned to the agent is dispatched, or refused (section 3) |
| The gateway's validation | `services/core/workitems/assignment.py` (`validate_assignment`, `validate_decomposition`) | An assignment or a subtask naming the agent is accepted, or refused with `UNKNOWN_AGENT` |
| A project's enabled agents | `services/core/workitems/assignment.py` (`permittedAgents`); `services/scrummaster/src/registry.js` (`getEffectiveAgents`) | The agent is listed, or not |
| The agents offered to the Refinement Agent | `services/scrummaster/src/prompt.js` (`## ALLOWED AGENTS`), from `getRefinementAssignableAgents` in `registry.js` | The agent's id and description appear, or not |
| Stream topology and archive | `services/scrummaster/src/index.js` (`bootstrapStreams`, `everyStreamGroup`); `services/core/workitems/a2a_archive.py` (`archive_targets`) | The agent's stream has a group and is archived |
| Project containers | `setup/runtime/main.ts`, through `setup/channel-suffixes.js` | The container consumes the agent's stream |

A surface that is per project (a project's enabled agents, the stream topology, the archive targets and a project container's streams) shows a change for a project that lists the agent. Enabling an agent in an existing project is the one-line edit of section 2, step 3.

## 6. Restart order

Restart in this order, always:

1. **Core's services, then ScrumMaster.** Core's services that mount the modules are `migrate` (a one-shot that runs the database migration and exits), `api`, `relay`, `consumers` and `librarian` (`services/core/docker-compose.yml`, each mounting `../../setup/modules` at `/agent-docs/modules`). Only `api`, `relay`, `consumers` and `librarian` are long-running and need the restart. ScrumMaster mounts `setup/` at `/agent-docs` (`services/scrummaster/docker-compose.yml`). ScrumMaster's startup creates the consumer group of every enabled agent's stream before anything is dispatched (`bootstrapStreams`), and each group starts at the stream's beginning (`ensureGroup` creates it at `'0'`).
2. **The PM Agents container and each project container.** A runtime reads the agents it consumes for at startup, from the manifests (`setup/channel-suffixes.js`). A project's `dev` container runs `tail -f /dev/null`, so restarting it starts no runtime: after each restart, start the runtime by hand (the last command below). The PM Agents container (`pm-agents` in `services/core/docker-compose.yml`) reads each project's `agents` list at its entrypoint, so it restarts here too.

The gap between the two steps loses nothing. The group created in step 1 reads from the stream's beginning, so a task dispatched between the steps waits on the stream and is consumed when step 2 completes.

Commands, from the repository root. The modules are bind mounts, so a restart is enough and no image is rebuilt.

```
docker compose -f services/core/docker-compose.yml restart api relay consumers librarian
docker compose -f services/scrummaster/docker-compose.yml restart scrummaster
docker compose -f services/core/docker-compose.yml restart pm-agents
docker compose -f projects/<project>/docker-compose.yml restart dev      # each project
docker compose -f projects/<project>/docker-compose.yml exec dev tini -s -- node /agent-docs/runtime/main.ts &   # each project, after its restart
```

Run the last two lines once for each project directory under `projects/`; the runtime command is the one `scripts/init-project.sh` prints and `docs/UserGuide.md` documents. The project container's compose service is named `dev` and its container `<project>-dev` (`scripts/init-project.sh`).

## 7. Checks

After the restarts:

- ScrumMaster's log says `[registry] Loaded <n> agent(s) from <m> module(s)`, and Core's registry loads the same agents.
- A retired or renamed id still named in a project's list is logged absent, once per project.
- Every enabled agent's stream has a consumer group `agent-<suffix>`: `XINFO GROUPS vertair:agent:<project>:<suffix>` on Redis (`scripts/redis-streams-health.sh` reports the streams). With no suffixes, the script inspects only `refinement`, `backend`, `frontend` and `devops`, so pass every suffix to check, including the added agent's `routing.channelSuffix`: `scripts/redis-streams-health.sh <project> refinement backend frontend devops <new-suffix>`.
- A work item assigned to the agent in a project that lists it is dispatched, and the session's environment has `VERTAIR_AGENT_ID` set to the agent's id.

## 8. Not covered here

- Running this procedure on a live install is a separate step. This document is its text. The offline pieces it relies on are proved by their suites: the registries (Core's and ScrumMaster's), the runtime's launch tests, and the engine's test of project registration (`setup/graphs/engine/test/config-init-cli.test.js`).
- No command or screen performs a roster change. It is a file edit and the restarts above.
