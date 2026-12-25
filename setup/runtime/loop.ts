// The step loop (Agent Runtime REQ-03 to REQ-06, REQ-08, REQ-13).
//
// A dispatch starts a session on its thread; the dispatch's envelope
// messageId names the session. The session runs one step per turn: each
// step's start is recorded in Core before its turn is launched, and its end,
// with its messages and its stop outcome, before the session advances
// (CP-02). A later turn of the same session comes only from a message queued
// to that session that is not a dispatch (injectMessage), and the session's
// `Max session turns` caps how many turns it runs (REQ-08, CP-03); each
// dispatch, a rework included, starts a new session on the thread.
//
// A failed turn ends its step as failed and the work item gets one `failed`
// report: nothing is replayed (REQ-13). A redelivered entry whose session
// already has a step is never run again: a session whose steps all ended
// repeats its report, which the gateway applies once per messageId, and a
// step a crash left unended is ended as failed, with the same one report,
// unless a later session has a step on the thread. The
// thread's other steps without an end, such as a decision's, are ended with
// it (Concurrent Sessions REQ-09). A dispatch that could not be given a step
// at any of its attempts gets a `failed` report too (its REQ-10), and one
// that has no step when the runtime is told to stop is left on its stream
// (its REQ-11).
//
// A message queued to the session is never dropped (REQ-09, CP-22): the
// session leaves the registry in the same tick as its last inbox read, so a
// message queued after that finds no running session and its sender keeps it
// on the thread (setup/runtime/subagents.ts), and every message still in the
// inbox then (the turn cap reached, a failed or cancelled turn) is kept on
// the thread as a queued record before the session's report.
import type { CoreClient } from './core-client.ts';
import { CoreError } from './core-client.ts';
import { extractPrompt, readToolTable, sessionLaunch } from './launch.ts';
import type { Launch } from './launch.ts';
import { takeThreadLease } from './lease.ts';
import type { LeaseTimings } from './lease.ts';
import type { TurnResult } from './turn.ts';
import { dispatchSide } from './subagents.ts';
import type { RuntimeEnv } from './subagents.ts';

export interface LoopTimings extends LeaseTimings {
  turnWallMs: number;
  cancelGraceMs: number;
  // How long after its first try a step's end is still sent again.
  stepEndRetryMs: number;
}

export interface LoopOptions {
  core: CoreClient;
  project: string;
  redisHost: string;
  token: string;
  holder: string;
  timings: LoopTimings;
  // Publishes a terminal task status for a dispatch to the gateway stream,
  // under the given messageId.
  report(envelope: any, status: Record<string, unknown>, messageId: string): Promise<void>;
  // What the start-up sweep could not confirm about the end of an earlier
  // runtime's turn on this thread, for the diagnostic of its lost session.
  unconfirmed?(threadId: string): string | null;
}

// One turn's input: the prompt and the message it answers.
interface TurnInput {
  prompt: string;
  lastMessageId: string | undefined;
}

interface Side {
  kind: string;
  name: string;
  run(input: TurnInput, step: any, onStart: (turn: { cancel(reason: string): void }) => void): Promise<TurnResult>;
}

interface Session {
  inbox: any[];
}

const STOP_TURN_CAP = 'turn-cap';
const STOP_WALL_CAP = 'wall-clock-cap';

// The time between two tries to record a step's end.
const STEP_END_PAUSE_MS = 1000;

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

// The report's messageId for a session: fixed, so a repeated report is one
// the gateway has already applied.
const reportId = (session: string) => `${session}:status`;

export function createLoop(options: LoopOptions) {
  const { core, project, timings } = options;
  const sessions = new Map<string, Session>();
  let stopping = false;

  // Thrown for a dispatch that has no step yet when the runtime is told to
  // stop. `notStarted` leaves its stream entry pending, with no attempt used
  // (setup/commons/tools/streams.js).
  function refuseIfStopping(session: string) {
    if (stopping) throw Object.assign(new Error(`the runtime is stopping; ${session} is not started`), { notStarted: true });
  }

  // ---------------------------------------------------------------------
  // Side selection (REQ-06). The one place a dispatch's side is chosen: the
  // working side of the agent the dispatch's block names, from the installed
  // modules (setup/runtime/subagents.ts). A handler side runs its own
  // module's handler, which runs the agent's prompt as one harness turn
  // through the binding's launch (`harness_turn`); a prompt-backed side is
  // run by the runtime; a non-standard agent runs one harness turn. The side
  // is resolved when the session's first turn runs, and its kind and name
  // are then the ones the step records.
  // ---------------------------------------------------------------------
  function selectSide(launch: Launch, envelope: any): Side {
    const env: RuntimeEnv = {
      core, project, redisHost: options.redisHost, token: options.token, holder: options.holder, timings,
      inject(threadId, message) {
        const state = sessions.get(threadId);
        if (!state) return false;
        state.inbox.push(message);
        return true;
      },
    };
    let resolved: Promise<Side> | null = null;
    const side: Side = {
      kind: 'unresolved',
      name: launch.agentId,
      async run(input, step, onStart) {
        resolved ||= dispatchSide(env, {
          launch, threadId: envelope.taskId, contextId: envelope.contextId, session: envelope.messageId,
          drain: () => sessions.get(envelope.taskId)?.inbox.splice(0) ?? [],
        });
        let chosen: Side;
        try {
          chosen = await resolved;
        } catch (err: any) {
          return { outcome: 'failed', reason: 'modules_unreadable', diagnostic: err.message, output: '' };
        }
        side.kind = chosen.kind;
        side.name = chosen.name;
        return chosen.run(input, step, onStart);
      },
    };
    return side;
  }
  // ---------------------------------------------------------------------

  async function publish(envelope: any, session: string, outcome: string, reason?: string, diagnostic?: string) {
    if (outcome === 'completed') {
      await options.report(envelope, { status: 'completed' }, reportId(session));
    } else if (outcome === 'failed') {
      await options.report(envelope, { status: 'failed', reason, diagnostic }, reportId(session));
    }
  }

  // A step's outcome as the work item's report sees it: a turn cancelled by
  // its wall-clock cap, or one whose lease was lost, fails the dispatch; a
  // turn cancelled because its work item was cancelled reports nothing.
  function reported(result: TurnResult): { outcome: string; reason?: string; diagnostic?: string } {
    if (result.outcome === 'cancelled' && result.reason !== 'cancelled') {
      return { outcome: 'failed', reason: result.reason, diagnostic: result.diagnostic };
    }
    return { outcome: result.outcome, reason: result.reason, diagnostic: result.diagnostic };
  }

  // Records a step's end. When Core cannot be reached or answers a 5xx, the
  // end is sent again for a bounded time, so a short outage does not turn a
  // finished turn into an interrupted one (Concurrent Sessions REQ-09). The
  // caller still holds the thread's lease, whose renewals go on meanwhile.
  async function endStep(threadId: string, stepId: string, record: Record<string, unknown>) {
    const deadline = Date.now() + timings.stepEndRetryMs;
    for (;;) {
      try {
        return await core.endStep(threadId, stepId, record);
      } catch (err: any) {
        // The step's end is already recorded: an earlier end stands, which may
        // be this one, whose answer was lost.
        if (err instanceof CoreError && err.status === 409 && err.code === 'step-ended') return err.body?.step;
        if (err instanceof CoreError && err.status >= 400 && err.status < 500) throw err;
        if (Date.now() + STEP_END_PAUSE_MS > deadline) throw err;
        console.error(`[runtime] Could not record the end of step ${stepId} on ${threadId}, trying again: ${err.message}`);
        await sleep(STEP_END_PAUSE_MS);
      }
    }
  }

  // Ends every step of a thread that has no end, whatever its session
  // (Concurrent Sessions REQ-09). Called under the thread's lease and before
  // this dispatch runs anything, so the runtime that started them is gone.
  async function endOpenSteps(threadId: string, steps: any[], diagnostic: string) {
    for (const step of steps.filter(s => !s.endedAt)) {
      await endStep(threadId, step.id, { outcome: 'failed', detail: { ...(step.detail || {}), reason: 'interrupted', diagnostic } });
    }
  }

  function interruptedDiagnostic(threadId: string): string {
    const unconfirmed = options.unconfirmed?.(threadId);
    return `the runtime stopped while this step ran; it is not replayed${unconfirmed ? `; ${unconfirmed}` : ''}`;
  }

  // A redelivered entry: its session already has a first step.
  async function redelivered(envelope: any, session: string) {
    const all = [...((await core.readThread(envelope.taskId)).steps || [])].sort((a: any, b: any) => a.seq - b.seq);
    const steps = all.filter((s: any) => s.session === session);
    const diagnostic = interruptedDiagnostic(envelope.taskId);
    // Once a later session has a step on the thread, the item's status is that
    // session's to report: this one's interruption is recorded, not reported.
    const superseded = all.some((s: any) => s.session && s.session !== session && s.seq > steps[0]?.seq);
    if (steps.some((s: any) => !s.endedAt)) {
      // REQ-13: a step whose start is recorded and whose end is not was cut
      // off by a crash. It is reported failed once and is not run again.
      console.error(`[runtime] Session ${session} on ${envelope.taskId} was interrupted; ${superseded ? 'a later session ran, so it is not reported' : 'reporting it failed'}, not running it again`);
      if (!superseded) await publish(envelope, session, 'failed', 'interrupted', diagnostic);
      await endOpenSteps(envelope.taskId, all, diagnostic);
      return;
    }
    await endOpenSteps(envelope.taskId, all, diagnostic);
    // REQ-04: a duplicate delivery runs no second step.
    const last = steps[steps.length - 1];
    console.log(`[runtime] ${envelope.messageId} on ${envelope.taskId} already ran; not running it again`);
    if (last) {
      const detail = last.detail || {};
      if (superseded && detail.reason === 'interrupted') return;
      const outcome = last.outcome === 'cancelled' && detail.reason !== 'cancelled' ? 'failed' : last.outcome;
      await publish(envelope, session, outcome, detail.reason, detail.diagnostic);
    }
  }

  // Ends a session's registration and takes what its inbox still holds, in
  // one tick: a message queued after this finds no running session.
  function closeSession(threadId: string, state: Session): any[] {
    if (sessions.get(threadId) === state) sessions.delete(threadId);
    return state.inbox.splice(0);
  }

  // Keeps each message a session did not answer on its thread, as a queued
  // record, as a sender with no running session does (subagents.ts), so the
  // thread's next assembly reads it.
  async function keepQueued(threadId: string, session: string, messages: any[]) {
    for (const message of messages) {
      const step = await core.startStep(threadId, { messages: [message], detail: { kind: 'queued', session } });
      await core.endStep(threadId, step.id, { outcome: 'completed' });
    }
  }

  async function runSession(envelope: any, lease: any, first: any) {
    const threadId = envelope.taskId;
    const session = envelope.messageId;

    const dispatchPrompt = extractPrompt(envelope.payload);
    let launch: Launch;
    try {
      if (!dispatchPrompt) throw Object.assign(new Error('payload has no text Part'), { reason: 'invalid_message' });
      let toolTable;
      try {
        toolTable = readToolTable();
      } catch (err: any) {
        throw Object.assign(new Error(`the binding's tables cannot be read: ${err.message}`), { reason: 'binding_tables_unreadable' });
      }
      launch = sessionLaunch(dispatchPrompt, toolTable);
    } catch (err: any) {
      const reason = err.reason || 'invalid_message';
      console.error(`[runtime] Dispatch ${session} on ${threadId} is unusable: ${err.message}`);
      await endStep(threadId, first.id, { outcome: 'failed', detail: { turn: 1, reason, diagnostic: err.message } });
      await publish(envelope, session, 'failed', reason, err.message);
      return;
    }

    const side = selectSide(launch, envelope);
    const state: Session = { inbox: [] };
    sessions.set(threadId, state);
    try {
      let step = first;
      let turn = 1;
      // The queued message the running turn answers: its step's end records
      // it again before the answer, because Core replaces a step's messages
      // with the end's, and a queued message stays on the thread (CP-22).
      let answering: any[] = [];
      let input: TurnInput = { prompt: launch.prompt, lastMessageId: envelope.payload?.messageId };
      for (;;) {
        const result = await side.run(input, step, t => lease.watch(t));
        lease.watch(null);

        // REQ-08: a later turn comes only from a queued message, one turn per
        // message in the order queued (a handler is invoked exactly once for
        // each inbound message), and the session's turn cap ends it with a
        // turn-cap stop.
        let next: any[] | null = null;
        let stop: string | null = null;
        if (result.outcome === 'completed' && state.inbox.length) {
          if (launch.maxSessionTurns !== null && turn >= launch.maxSessionTurns) stop = STOP_TURN_CAP;
          else next = [state.inbox.shift()];
        } else if (result.outcome === 'cancelled' && result.reason === 'timeout') {
          stop = STOP_WALL_CAP;
        }
        const end: Record<string, unknown> = {
          outcome: result.outcome,
          messages: [...answering, { role: 'agent', text: result.output }],
          detail: {
            turn,
            side: side.kind,
            handler: side.name,
            args: launch.args,
            ...(result.reason ? { reason: result.reason } : {}),
            ...(result.diagnostic ? { diagnostic: result.diagnostic } : {}),
            ...(stop === STOP_TURN_CAP ? { pending: state.inbox.length } : {}),
          },
        };
        if (stop) end.stop = stop;
        // CP-02: the step's records are persisted before the session advances.
        await endStep(threadId, step.id, end);

        if (!next) {
          // The session ends: what its inbox holds now, including a message
          // queued while its last step's end was recorded, is kept on the
          // thread before the report.
          await keepQueued(threadId, session, closeSession(threadId, state));
          const { outcome, reason, diagnostic } = reported(result);
          await publish(envelope, session, outcome, reason, diagnostic);
          return;
        }
        turn += 1;
        const queuedId = next.find(m => m && m.messageId)?.messageId;
        const started = await core.startStep(threadId, {
          session,
          ...(queuedId ? { messageId: queuedId } : {}),
          messages: next,
          detail: { turn },
        });
        if (started.duplicate) throw new Error(`queued message ${queuedId} already has a step on ${threadId}`);
        step = started;
        answering = next;
        input = {
          prompt: next.map(m => extractPrompt(m) ?? (typeof m.text === 'string' ? m.text : JSON.stringify(m))).join('\n\n'),
          lastMessageId: queuedId ?? input.lastMessageId,
        };
      }
    } finally {
      // A session cut short by an error keeps its unanswered messages too,
      // when Core takes them.
      const left = closeSession(threadId, state);
      if (left.length) {
        await keepQueued(threadId, session, left).catch(err => {
          console.error(`[runtime] ${left.length} message(s) queued to ${session} on ${threadId} could not be kept: ${err.message}`);
        });
      }
    }
  }

  return {
    // Runs one dispatch: takes the thread's lease, records the session's
    // first step and runs the session. Returns once the dispatch is settled,
    // whatever its outcome; throws only when Core could not be reached before
    // the session's first step was recorded, or when a step's end could not
    // be recorded, so the stream entry stays pending and is never replayed,
    // or when the runtime is stopping and the session has no step yet.
    async runDispatch(envelope: any): Promise<void> {
      const threadId = envelope.taskId;
      const session = envelope.messageId;
      // Asked before each try, so a stop also ends the wait for a lease that
      // another flow holds.
      const lease = await takeThreadLease({
        ...core,
        takeLease(...args) {
          refuseIfStopping(session);
          return core.takeLease(...args);
        },
      }, threadId, options.holder, timings);
      try {
        if (lease.cancelled) {
          // REQ-13: a cancelled thread takes no new work. Its item needs no
          // report, but what a crash left open on it is ended.
          console.log(`[runtime] Thread ${threadId} is cancelled; ${session} starts no step`);
          await endOpenSteps(threadId, (await core.readThread(threadId)).steps || [], interruptedDiagnostic(threadId));
          return;
        }
        refuseIfStopping(session);
        const first = await core.startStep(threadId, {
          messageId: session,
          session,
          messages: [envelope.payload],
          detail: { turn: 1 },
        });
        if (first.duplicate) {
          await redelivered(envelope, session);
          return;
        }
        await runSession(envelope, lease, first);
      } finally {
        await lease.release();
      }
    },

    // Starts no further session. Those that run go on to their end.
    stop() {
      stopping = true;
    },

    // Reports a dispatch that the consumer gives up, after its last attempt or
    // at once when Core refuses it for good (Concurrent Sessions REQ-10), under
    // its session's fixed report id. An entry that names another project is not
    // this runtime's dispatch, so it gets no report.
    async giveUp(envelope: any, error: string): Promise<void> {
      if (!envelope.taskId || envelope.project !== project) return;
      console.error(`[runtime] Giving up ${envelope.messageId} on ${envelope.taskId}: ${error}`);
      await publish(envelope, envelope.messageId, 'failed', 'retries_exhausted', error);
    },

    // Queues a message that is not a dispatch to the thread's running
    // session, to be the input of its next turn (REQ-04, REQ-08). Returns
    // false when the thread has no running session.
    injectMessage(threadId: string, message: any): boolean {
      const state = sessions.get(threadId);
      if (!state) return false;
      state.inbox.push(message);
      return true;
    },
  };
}

export type Loop = ReturnType<typeof createLoop>;
