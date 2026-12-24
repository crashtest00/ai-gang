# ScrumMaster

The routing service between the core service and the agent containers. It
consumes canonical work-item events, decides what to dispatch and to whom,
publishes the dispatch onto the assigned agent's stream, and applies what the
agents send back — comments, subtasks, reassignments, outcomes — to the work
item they belong to. Every one of those paths runs over Redis Streams; the
service holds no database of its own.

Its two catalogs are read once, at startup:

- The module manifests under `VERTAIR_MODULES_PATH` (default
  `/agent-docs/modules`, which is `setup/modules`) — each module's
  `package.json` names the agents it offers, the stream suffix each one
  listens on, and its definition or, for a non-standard agent, its
  instruction file.
- `config/projects.json` — the projects, which agents each may use, and an
  optional `tools` policy. A project added here needs a restart before
  anything routes to it. A project naming an agent no module offers still
  loads; the agent is logged as absent and a task assigned to it is refused.

At each dispatch it reads the binding's tables
(`/agent-docs/binding/tables.json`), the skills and the instruction files, so
an edit to any of them takes effect on the next dispatch.

## Running the tests

```bash
npm test
```

The runner is `node --test --test-concurrency=1`: one file at a time,
deliberately. Several files share a real Redis instance and flush it between
cases, so running them concurrently makes them clear each other's state.

**A real Redis has to be listening first.** `test/streams.test.js`,
`test/idempotency.test.js`, `test/gateway.integration.test.js` and
`test/dispatch.integration.test.js` all talk to one at `localhost:16399`
rather than faking the transport, because what they are testing is the
transport's own behaviour: consumer groups, acknowledgement, redelivery,
retries and dead-lettering.

Nothing in this package provides that Redis. The only thing that does is the
test compose file next door, which is where the port number comes from:

```bash
# from the repository root, before running the tests
docker compose -f services/core/docker-compose.test.yml up --wait

cd services/scrummaster && npm test

# from the repository root, when you are done
docker compose -f services/core/docker-compose.test.yml down -v
```

`npm test` checks the port before it starts anything and stops with that
instruction if nothing answers. The check never starts the containers itself:
when they run, and whether their data is thrown away afterwards, stays the
caller's decision. Without it a bare `npm test` looked like it was working and
then hung — the Redis client retries a refused connection rather than failing,
so the first Redis-backed file waited forever with nothing on screen to say
what was missing.

To run a file that needs no Redis without that check, add `--ignore-scripts`.

The two overrides the test files honour, if Redis is somewhere else:
`REDIS_TEST_URL` (used by `test/streams.test.js` and
`test/idempotency.test.js`) and `REDIS_TEST_HOST`/`REDIS_TEST_PORT` (used by
the integration tests). The check dials whichever of those you have set.

## The semantic-retrieval evaluation harness

`evaluation/cli.js` scores Semantic Retrieval's frozen evaluation set
(`services/memory/tests/fixtures/semantic_evalset/`) against a live deployment,
and compares a layer-on (or degraded) run with a layer-off run (REQ-12, REQ-13).
Questions go through memory-api's `POST /retrieve`; work items go through
ScrumMaster's own dispatch code without launching an agent. Memory's selection
setting (`MEMORY_SEMANTIC_SELECTION` = `on` | `off` | `degraded`) is a
deployment setting the harness cannot change: the driver restarts memory-api
with each value and runs `run` in between.

| Subcommand | What it does | Required | Optional |
| --- | --- | --- | --- |
| `verify` | Checks each set file against REQ-12's recorded SHA-256; refuses, naming the file and both digests, on any difference. | `--set DIR` | — |
| `load` | Writes the corpus and assertions through Core, waits the freshness bound, and writes the id map. Once per deployment. | `--set DIR --core URL --semantics URL --project NAME --user NAME --out MAPFILE` | `--freshness-seconds N --settle-seconds N` |
| `run` | Scores one pass with the given label and writes a run file. Refuses answers that disagree with the label or whose semantic selection failed or (degraded) did not run. | `--set DIR --map MAPFILE --label on\|off\|degraded --memory URL --core URL --out RUNFILE` | `--kr-set FILE --deployment TEXT --commit SHA --timeout-ms N` |
| `compare` | Checks REQ-13's four conditions over two run files. | `--on RUNFILE --off RUNFILE` | `--out REPORTFILE` |

Environment: `load` reads Core's password from `CORE_PASSWORD`, never from an
argument, and never prints it. The other subcommands need no environment.

Exit codes:

- `0`: `verify`, `load` or `run` succeeded; `compare` found all four
  conditions hold, or, for an `--on` file labelled `degraded`, found that
  condition 1 fails.
- `1`: `compare` only, otherwise.
- `2`: a refusal (a changed set, mismatched runs, a run whose answers recorded a
  failed or unrun semantic selection) or any other error, including a missing
  argument or an unknown subcommand.

The full usage is the comment at the top of `evaluation/cli.js`.
