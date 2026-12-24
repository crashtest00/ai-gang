// A thread's ThreadState, the sides a step runs, and subagents as child
// threads (Agent Runtime REQ-06, REQ-09 to REQ-11; CP-14 to CP-23).
//
// The sides (REQ-06). A standard agent's working side is a handler side or a
// prompt-backed side:
//   - a handler side runs its handler, resolved in its own module's
//     `handlers` record (setup/runtime/tools.ts), once per turn, as
//     `execute(state, message)`. A handler runs the agent's prompt as one
//     harness turn through `state.execution.runHarnessTurn()`, the binding's
//     launch (setup/runtime/turn.ts), as the core module's `harness_turn`
//     does; a handler that throws fails its turn only;
//   - a prompt-backed side is run by the runtime (setup/runtime/prompt-side.ts).
// A non-standard agent, which has a manifest entry and no definition (Agent
// Definitions REQ-12), runs its dispatch as one harness turn.
//
// Subagents (REQ-09). A side's `subagents` relationships name the agents it
// may run as child threads. A child thread is created in Core with its
// parent's link, its relationship name (`as`) and its initial arguments
// (CP-15, CP-20); Core lists a thread's children by `as`, which is the
// registry (CP-16), and ThreadState reads the parent and the children from
// there (CP-17). The runtime injects the lifecycle tools, `subagents`,
// `subagent_create` and `subagent_message`, for each non-hidden relationship
// of a prompt-backed side (CP-18; a hidden one is refused at dispatch). A
// creation beyond a relationship's `maxInstances` is a tool error that says
// what to do instead (CP-19). The attachments a creation names are copied
// from the parent's directory into the child's, and the child is given its
// own paths (CP-21). A child runs on its own, under its own lease, and its
// completion or failure becomes a message queued to its parent, with the
// attachments its answer names copied into the parent's directory (CP-22,
// `parentCommunication: implicit`). The parent's session ending, for any
// reason, does not end a child (CP-23): nothing here cancels one.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { BINDING_TABLES, readToolTable, sessionLaunch } from './launch.ts';
import type { Launch } from './launch.ts';
import { takeThreadLease } from './lease.ts';
import type { LeaseTimings } from './lease.ts';
import { runTurn } from './turn.ts';
import type { TurnResult } from './turn.ts';
import { copyAttachment, threadDir } from './thread-dir.ts';
import { threadValues } from './values.ts';
import { decider } from './decide.ts';
import { promptSide } from './prompt-side.ts';
import type { TurnEnv } from './prompt-side.ts';
import { catalog as loadCatalog, handlerOf, promptOf, workingSide } from './tools.ts';
import type { AgentRecord, Catalog, ToolEntry } from './tools.ts';

export interface RuntimeEnv extends TurnEnv {
  holder: string;
  timings: TurnEnv['timings'] & LeaseTimings;
  // Queues a message to a thread's running session; false when the thread
  // has none in this process.
  inject(threadId: string, message: any): boolean;
}

export interface SideInput {
  prompt: string;
  lastMessageId: string | undefined;
}

export interface Side {
  kind: string;
  name: string;
  run(input: SideInput, step: any, onStart: (turn: { cancel(reason: string): void }) => void): Promise<TurnResult>;
}

export interface SideSpec {
  launch: Launch;
  threadId: string;
  contextId: string;
  session: string;
  // Takes the messages queued to the session since the last call.
  drain(): any[];
}

// ---------------------------------------------------------------------------
// The child sessions this process runs, for subagent_message and for a
// grandchild's completion. A work item's session is the loop's.
// ---------------------------------------------------------------------------

const childInboxes = new Map<string, any[]>();
const deliver = (env: RuntimeEnv, threadId: string, message: any): boolean => {
  if (env.inject(threadId, message)) return true;
  const inbox = childInboxes.get(threadId);
  if (!inbox) return false;
  inbox.push(message);
  return true;
};


// ---------------------------------------------------------------------------
// ThreadState
// ---------------------------------------------------------------------------

interface Execution {
  stepId: string;
  runHarnessTurn(): Promise<TurnResult>;
  respond(answer: { text?: string; attachments?: string[] }): void;
}

function threadState(env: RuntimeEnv, ids: { threadId: string; contextId: string; agentId: string; model: string }, relationships: any[], execution: Execution | null) {
  const values = threadValues(env.core, ids.threadId);
  const read = () => env.core.readChild(ids.threadId);
  const state: any = {
    threadId: ids.threadId,
    execution,
    getValue: values.getValue,
    setValue: values.setValue,
    decide: decider({ env, threadId: ids.threadId, contextId: ids.contextId, agentId: ids.agentId, model: ids.model }),
    // CP-17: the parent, and the children, as Core records them.
    async parent() {
      const thread = await read();
      return thread.parentId ? env.core.readChild(thread.parentId) : null;
    },
    async children(as?: string) {
      const thread = await read();
      return (thread.children || []).filter((c: any) => as === undefined || c.as === as);
    },
    // The registry, keyed by relationship name (CP-16).
    subagents: {
      list: async () => {
        const out: Record<string, any[]> = {};
        for (const rel of relationships) out[relName(rel)] = [];
        for (const c of await state.children()) (out[c.as] ||= []).push({ id: c.id, as: c.as, createdAt: c.createdAt });
        return out;
      },
      create: (as: string, args: any = {}) => createChild(env, state, ids, relationships, as, args),
      message: (childId: string, text: string) => messageChild(env, state, childId, text),
    },
  };
  return state;
}

const relName = (rel: any): string => rel.as || rel.agent;

// ---------------------------------------------------------------------------
// Subagent lifecycle
// ---------------------------------------------------------------------------

async function createChild(env: RuntimeEnv, parent: any, ids: { threadId: string; contextId: string }, relationships: any[], as: string, args: any) {
  const rel = relationships.find(r => relName(r) === as);
  if (!rel) {
    return { status: 'error', result: `no subagent relationship is named "${as}"; the relationships are: ${relationships.map(relName).join(', ') || 'none'}` };
  }
  const existing = await parent.children(as);
  if (rel.maxInstances !== undefined && existing.length >= rel.maxInstances) {
    // CP-19: a tool error with guidance.
    return {
      status: 'error',
      result: `the relationship "${as}" allows at most ${rel.maxInstances} instance${rel.maxInstances === 1 ? '' : 's'}, and ${existing.length} exist`
        + ` (${existing.map((c: any) => c.id).join(', ')}); send the existing child a message with subagent_message instead of creating another`,
    };
  }
  const initArguments = { ...(args || {}) };
  // CP-20: the initial arguments are persisted with the child's metadata.
  const child = await env.core.createChild(ids.threadId, as, initArguments);
  // CP-21: each attachment the creation names is copied into the child's
  // directory; the child is given its own path for it.
  const attachmentsKey = rel.initAttachmentsProperty || 'attachments';
  const messageKey = rel.initUserMessageProperty || 'message';
  const attachments = (Array.isArray(initArguments[attachmentsKey]) ? initArguments[attachmentsKey] : [])
    .map((relative: string) => copyAttachment(ids.threadId, child.id, relative));
  const initial = {
    kind: 'message', messageId: `${child.id}:start`, taskId: child.id, role: 'user',
    parts: [{ kind: 'text', text: String(initArguments[messageKey] ?? '') }],
    attachments,
  };
  // The child runs on its own: the parent's step does not wait for it, and
  // the parent's session ending does not stop it (CP-23).
  runChild(env, { child, rel, parentId: ids.threadId, contextId: ids.contextId, initial })
    .catch(err => console.error(`[runtime] Child thread ${child.id} (${as}) stopped: ${err.message}`));
  return { status: 'success', result: { id: child.id, as, parentId: ids.threadId, attachments } };
}

async function messageChild(env: RuntimeEnv, parent: any, childId: string, text: string) {
  const children = await parent.children();
  if (!children.some((c: any) => c.id === childId)) return { status: 'error', result: `${childId} is not a child of this thread` };
  const message = { kind: 'message', messageId: crypto.randomUUID(), taskId: childId, role: 'user', parts: [{ kind: 'text', text: String(text ?? '') }] };
  if (deliver(env, childId, message)) return { status: 'success', result: { id: childId, queued: true } };
  // A child with no running session keeps the message on its thread, for
  // its next assembly.
  const step = await env.core.startStep(childId, { messages: [message], detail: { kind: 'queued' } });
  await env.core.endStep(childId, step.id, { outcome: 'completed' });
  return { status: 'success', result: { id: childId, queued: true, persisted: true } };
}

// The child's launch: its prompt's model, through the binding's model table,
// and its prompt's tools and skills, as a dispatch block carries them.
function childLaunch(agent: AgentRecord, body: string): Launch {
  const prompt = promptOf(agent);
  const models = JSON.parse(fs.readFileSync(BINDING_TABLES, 'utf8')).models || {};
  const model = prompt ? (models[prompt.model] ?? prompt.model) : agent.entry.model;
  const tools = prompt ? prompt.tools || [] : agent.entry.tools || [];
  const skills = prompt ? prompt.skills || [] : agent.entry.skills || [];
  const block = ['## DISPATCH', `Agent id: ${agent.id}`, `Model: ${model}`, `Tools: ${tools.join(', ')}`, `Skills: ${skills.join(', ')}`, '', body];
  return sessionLaunch(block.join('\n'), readToolTable());
}

async function runChild(env: RuntimeEnv, run: { child: any; rel: any; parentId: string; contextId: string; initial: any }) {
  const { child, rel, parentId, initial } = run;
  const cat = await loadCatalog();
  const agent = cat.agent(rel.agent);
  const lease = await takeThreadLease(env.core, child.id, env.holder, env.timings);
  const inbox: any[] = [];
  childInboxes.set(child.id, inbox);
  let result: TurnResult;
  let answer: { text?: string; attachments?: string[] } = {};
  try {
    const session = `${child.id}:start`;
    const first = await env.core.startStep(child.id, { messageId: session, session, messages: [initial], detail: { turn: 1 } });
    if (!agent) {
      result = { outcome: 'failed', reason: 'unknown_agent', diagnostic: `no installed module offers the agent "${rel.agent}"`, output: '' };
    } else {
      const body = [initial.parts[0].text, ...(initial.attachments.length ? ['', 'Attachments:', ...initial.attachments] : [])].join('\n');
      const side = sideFor(env, cat, agent, {
        launch: childLaunch(agent, body), threadId: child.id, contextId: run.contextId, session,
        drain: () => inbox.splice(0),
      }, a => { answer = a; });
      result = await side.run({ prompt: body, lastMessageId: initial.messageId }, first, t => lease.watch(t));
      lease.watch(null);
    }
    await env.core.endStep(child.id, first.id, {
      outcome: result.outcome, messages: [{ role: 'agent', text: answer.text ?? result.output }],
      detail: { turn: 1, ...(result.reason ? { reason: result.reason } : {}), ...(result.diagnostic ? { diagnostic: result.diagnostic } : {}) },
    });
  } finally {
    // A message queued to the child that its turn did not take is kept on
    // its thread, as messageChild keeps one when the child is not running;
    // from here on, messageChild finds it not running.
    childInboxes.delete(child.id);
    for (const message of inbox.splice(0)) {
      try {
        const step = await env.core.startStep(child.id, { messages: [message], detail: { kind: 'queued' } });
        await env.core.endStep(child.id, step.id, { outcome: 'completed' });
      } catch (err: any) {
        console.error(`[runtime] A message queued to child thread ${child.id} could not be kept: ${err.message}`);
      }
    }
    await lease.release();
  }

  // CP-22: the child's completion or failure, as a message queued to its
  // parent, with the attachments its answer names copied to the parent.
  const copied = (answer.attachments || []).map(relative => copyAttachment(child.id, parentId, relative));
  const outcome = result.outcome === 'completed' ? 'completed' : 'failed';
  const message = {
    kind: 'message', messageId: crypto.randomUUID(), taskId: parentId, role: 'user',
    parts: [{ kind: 'text', text: `The subagent "${child.as}" (${child.id}) ${outcome}${result.reason ? ` (${result.reason})` : ''}: ${answer.text ?? result.output}` }],
    attachments: copied,
    metadata: { subagent: { id: child.id, as: child.as, outcome } },
  };
  if (!deliver(env, parentId, message)) {
    // The parent has no running session: the message is kept on its thread,
    // for the parent's next assembly.
    const step = await env.core.startStep(parentId, { messages: [message], detail: { kind: 'queued', subagent: child.id } });
    await env.core.endStep(parentId, step.id, { outcome: 'completed' });
  }
}

// ---------------------------------------------------------------------------
// The lifecycle tools (CP-18)
// ---------------------------------------------------------------------------

function lifecycleTools(relationships: any[]): ToolEntry[] {
  const visible = relationships.filter(r => !r.hidden);
  if (!visible.length) return [];
  const names = visible.map(relName).join(', ');
  return [
    {
      name: 'subagents', kind: 'lifecycle', description: `Lists this thread's subagents by relationship (${names}).`,
      definition: { execute: async (state: any) => ({ status: 'success', result: await state.subagents.list() }) },
    },
    {
      name: 'subagent_create', kind: 'lifecycle',
      description: `Creates a subagent: args { as (one of ${names}), message, attachments? }.`,
      definition: { execute: (state: any, args: any) => { const { as, ...rest } = args || {}; return state.subagents.create(as, rest); } },
    },
    {
      name: 'subagent_message', kind: 'lifecycle', description: 'Queues a message to a subagent: args { id, message }.',
      definition: { execute: (state: any, args: any) => state.subagents.message(args?.id, args?.message) },
    },
  ];
}

// ---------------------------------------------------------------------------
// The side a step runs
// ---------------------------------------------------------------------------

// The side of `agent` a step runs. `answered` receives a handler's
// `respond()`, the answer a child's completion carries.
export function sideFor(env: RuntimeEnv, cat: Catalog, agent: AgentRecord, spec: SideSpec, answered: (a: { text?: string; attachments?: string[] }) => void = () => {}): Side {
  const harnessTurn = (input: SideInput, step: any, onStart: (turn: { cancel(reason: string): void }) => void) => {
    const turn = runTurn({
      launch: spec.launch, prompt: input.prompt, project: env.project, redisHost: env.redisHost,
      threadId: spec.threadId, contextId: spec.contextId, lastMessageId: input.lastMessageId, token: env.token,
      outputFile: path.join(threadDir(spec.threadId).steps, `${step.id}.log`),
      wallMs: env.timings.turnWallMs, graceMs: env.timings.cancelGraceMs,
    });
    onStart(turn);
    return turn.result;
  };
  const ids = { threadId: spec.threadId, contextId: spec.contextId, agentId: agent.id, model: spec.launch.model };
  const working = workingSide(agent);

  if (!agent.definition) {
    // A non-standard agent: one harness turn, as v10.0 ran it.
    return { kind: 'harness', name: 'harness', run: harnessTurn };
  }
  if (!working) {
    return { kind: 'none', name: 'none', run: async () => ({ outcome: 'failed', reason: 'no_working_side', diagnostic: `${agent.id} has no working side`, output: '' }) };
  }
  const relationships = Array.isArray(working.side.subagents) ? working.side.subagents : [];

  if (working.kind === 'prompt') {
    return promptSide({
      env, catalog: cat, agent, side: working.side, launch: spec.launch, threadId: spec.threadId, contextId: spec.contextId,
      session: spec.session, drain: spec.drain,
      state: threadState(env, ids, relationships, null),
      lifecycleTools: lifecycleTools(relationships),
    });
  }

  const handler = handlerOf(agent, working.side);
  return {
    kind: 'handler',
    name: working.side.handler,
    async run(input, step, onStart) {
      if (!handler) {
        return { outcome: 'failed', reason: 'unknown_handler', diagnostic: `${agent.id}'s handler "${working.side.handler}" is not in its module's handlers record`, output: '' };
      }
      let turnResult: TurnResult | null = null;
      let answer: { text?: string; attachments?: string[] } | null = null;
      const execution: Execution = {
        stepId: step.id,
        async runHarnessTurn() {
          turnResult = await harnessTurn(input, step, onStart);
          return turnResult;
        },
        respond(a) { answer = a; answered(a); },
      };
      const state = threadState(env, ids, relationships, execution);
      const message = { role: 'user', messageId: input.lastMessageId, text: input.prompt };
      try {
        await handler.execute(state, message);
      } catch (err: any) {
        // A handler that throws fails this turn only.
        return { outcome: 'failed', reason: 'handler_error', diagnostic: err.message, output: (turnResult as TurnResult | null)?.output ?? '' };
      } finally {
        state.execution = null;
      }
      if (turnResult) return turnResult;
      return { outcome: 'completed', output: (answer as any)?.text ?? '' };
    },
  };
}

// The side a dispatch runs, from the agent its block names (the loop's side
// selection, setup/runtime/loop.ts).
export async function dispatchSide(env: RuntimeEnv, spec: SideSpec): Promise<Side> {
  const cat = await loadCatalog();
  const agent = cat.agent(spec.launch.agentId);
  if (!agent) {
    return {
      kind: 'none', name: 'none',
      run: async () => ({ outcome: 'failed', reason: 'unknown_agent', diagnostic: `no installed module offers the agent "${spec.launch.agentId}"`, output: '' }),
    };
  }
  return sideFor(env, cat, agent, spec);
}
