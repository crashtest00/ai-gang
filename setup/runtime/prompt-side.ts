// A prompt-backed side, run by the runtime itself (Agent Runtime REQ-06,
// REQ-07; CP-07 to CP-13, CP-32), and the structured turn it calls the model
// with (REQ-06, REQ-10).
//
// The structured turn. The model runs as one harness turn with every harness
// tool removed, given the assembled context as its prompt, on standard
// input, and a schema for its answer, which is read from the
// `structured_output` field of the turn's JSON output (Decision 1, answered;
// the spike's S3). It is launched as every turn is (setup/runtime/turn.ts):
// the binding's command, from a snapshot, under the wall-clock cap.
//
// A step of a prompt-backed side runs in the runtime page's order (§3,
// CP-32):
//   1. drain the queue: messages queued to the session while it ran are
//      persisted on the thread;
//   2. assemble the context, in §4's order (CP-07): interpolate the system
//      prompt, after_system_message, a stable snapshot of the eligible
//      persisted messages, filter_messages once, transform to provider
//      messages, prefilter_llm_history, then the provider request. Each
//      recorded tool result is read among the messages, at its place. The
//      snapshot is the set of messages persisted when filter_messages starts
//      (CP-08, CP-09); a message queued after it waits for the next
//      assembly (CP-10), and queuing one restarts nothing (CP-11). Hooks are
//      refused at dispatch (REQ-02), so each hook point passes its input on
//      unchanged;
//   3. call the model, one structured turn;
//   4. persist the response, as a model record on the thread;
//   5. execute the tool calls sequentially (setup/runtime/tools.ts);
//   6. persist each result, as a tool record, before the next call;
//   7. evaluate the stop conditions: an answer with no tool call ends the
//      turn, and `stopOnResponse` records it as the `response` stop; a side's
//      `maxSteps` ends the turn at that many steps, with the `max-steps`
//      stop.
import crypto from 'node:crypto';
import { structuredLaunch } from './launch.ts';
import type { Launch } from './launch.ts';
import { runTurn } from './turn.ts';
import type { TurnResult } from './turn.ts';
import { threadDir } from './thread-dir.ts';
import { executeToolCalls, promptOf } from './tools.ts';
import type { AgentRecord, Catalog, ToolCall, ToolEntry, ToolResult } from './tools.ts';

// What a turn needs from the runtime that runs it.
export interface TurnEnv {
  core: any;
  project: string;
  redisHost: string;
  token: string;
  timings: { turnWallMs: number; cancelGraceMs: number };
}

// ---------------------------------------------------------------------------
// The structured turn
// ---------------------------------------------------------------------------

export interface StructuredTurn {
  launch: Launch;
  prompt: string;
  schema: object;
  threadId: string;
  contextId: string;
  lastMessageId?: string;
  outputName: string;
  onStart?(turn: { cancel(reason: string): void }): void;
}

export type StructuredAnswer = { ok: true; answer: any; result: TurnResult } | { ok: false; result: TurnResult };

export async function runStructuredTurn(env: TurnEnv, spec: StructuredTurn): Promise<StructuredAnswer> {
  const turn = runTurn({
    launch: structuredLaunch(spec.launch, spec.schema),
    prompt: spec.prompt,
    project: env.project,
    redisHost: env.redisHost,
    threadId: spec.threadId,
    contextId: spec.contextId,
    lastMessageId: spec.lastMessageId,
    token: env.token,
    outputFile: `${threadDir(spec.threadId).steps}/${spec.outputName}.log`,
    wallMs: env.timings.turnWallMs,
    graceMs: env.timings.cancelGraceMs,
  });
  spec.onStart?.(turn);
  const result = await turn.result;
  if (result.outcome !== 'completed') return { ok: false, result };
  let parsed: any;
  try {
    parsed = JSON.parse(result.output.trim());
  } catch {
    return { ok: false, result: { ...result, outcome: 'failed', reason: 'structured_output_unreadable', diagnostic: result.output.slice(0, 500) } };
  }
  if (!parsed || typeof parsed !== 'object' || !('structured_output' in parsed)) {
    return { ok: false, result: { ...result, outcome: 'failed', reason: 'structured_output_missing', diagnostic: result.output.slice(0, 500) } };
  }
  return { ok: true, answer: parsed.structured_output, result };
}

// ---------------------------------------------------------------------------
// The step
// ---------------------------------------------------------------------------

// The model's answer: its text, and the tools it calls, in order.
export const ANSWER_SCHEMA = {
  type: 'object',
  properties: {
    text: { type: 'string' },
    toolCalls: {
      type: 'array',
      items: { type: 'object', properties: { name: { type: 'string' }, args: { type: 'object' } }, required: ['name'] },
    },
  },
  required: ['text'],
};

// The context's parts, in the runtime page's §4 order (CP-07).
export const ASSEMBLY_ORDER = [
  'system',
  'after_system_message',
  'snapshot',
  'filter_messages',
  'provider_messages',
  'prefilter_llm_history',
  'dispatch',
];

export interface PromptSideSpec {
  env: TurnEnv;
  catalog: Catalog;
  agent: AgentRecord;
  side: any;
  launch: Launch;
  threadId: string;
  contextId: string;
  session: string;
  state: any;
  // The lifecycle tools of the side's non-hidden relationships (CP-18).
  lifecycleTools: ToolEntry[];
  // Takes every message queued to the session since the last drain.
  drain(): any[];
}

const text = (message: any): string => {
  if (!message) return '';
  if (typeof message.text === 'string') return message.text;
  if (Array.isArray(message.parts)) return message.parts.filter((p: any) => p.kind === 'text').map((p: any) => p.text).join('\n\n');
  return JSON.stringify(message);
};

function interpolate(template: string, values: Record<string, unknown>): string {
  return template.replace(/\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}/g, (whole, key) => (key in values ? String(values[key]) : whole));
}

// The tools offered to the side: the prompt's declared tools that an
// installed module declares and the dispatch granted, then the lifecycle
// tools. A capability tool, a row of the binding's tool table, is a harness
// tool, which a structured turn has none of.
function offeredTools(spec: PromptSideSpec, prompt: any): Map<string, ToolEntry> {
  const offered = new Map<string, ToolEntry>();
  for (const name of prompt.tools || []) {
    if (!spec.launch.tools.includes(name)) continue;
    const entry = spec.catalog.tool(name);
    if (entry) offered.set(name, entry);
  }
  for (const entry of spec.lifecycleTools) offered.set(entry.name, entry);
  return offered;
}

// The context's assembly (step 2). Each part is computed in the page's
// order, and its name is recorded as it is computed.
async function assemble(spec: PromptSideSpec, prompt: any, offered: Map<string, ToolEntry>) {
  const parts: string[] = [];
  const thread = await spec.env.core.readThread(spec.threadId);
  // 1. The system prompt, interpolated with the thread's initial arguments.
  parts.push('system');
  const system = interpolate(String(prompt.prompt ?? ''), { ...(thread.arguments || {}) });
  // 2. after_system_message: no hook runs, so no message is added.
  parts.push('after_system_message');
  // 3. The stable snapshot: every message persisted on the thread now, in
  // the order its records were written.
  parts.push('snapshot');
  const steps = [...(thread.steps || [])].sort((a: any, b: any) => a.seq - b.seq);
  // A turn record of this side repeats its last model answer, which the
  // model record already holds, so that copy is not read twice.
  const repeated = (s: any, m: any) => s.detail?.side === 'prompt' && m?.role === 'agent';
  // A tool's result is recorded apart from the messages, and is read at its
  // record's place (Agent Memory Query REQ-08).
  const snapshot = steps.flatMap((s: any) => [
    ...(s.messages || []).filter((m: any) => !repeated(s, m)).map((m: any) => ({ step: s.id, message: m, result: null })),
    ...(s.toolResults || []).map((r: ToolResult) => ({ step: s.id, message: null, result: r })),
  ]);
  // 4. filter_messages, once, over the snapshot.
  parts.push('filter_messages');
  const filtered = snapshot;
  // 5. The provider's messages.  parts.push('provider_messages');
  // A tool's result is one line of JSON, so
  // no text in it can start a line of the request.
  const messages = filtered.map(({ message, result }) => (result
    ? { role: 'tool', text: JSON.stringify({ name: result.name, status: result.status, result: result.result }) }
    : { role: message.role === 'agent' ? 'assistant' : (message.role || 'user'), text: text(message) }));
  // 6. prefilter_llm_history.
  parts.push('prefilter_llm_history');
  const history = messages;
  // 7. The provider request.
  parts.push('dispatch');
  const tools = [...offered.values()].map(t => ({ name: t.name, kind: t.kind, description: t.description }));
  const request = [
    '## SYSTEM', system, '',
    '## TOOLS', JSON.stringify(tools), '',
    '## MESSAGES', ...history.map(m => `${m.role}: ${m.text}`), '',
    '## ANSWER', 'Answer with your text, and in toolCalls each tool you call, in the order to call them.',
  ].join('\n');
  return {
    request,
    record: { parts, system, snapshot: snapshot.filter(s => s.message).map(s => s.message.messageId ?? null), messages: history, tools: tools.map(t => t.name) },
  };
}

export function promptSide(spec: PromptSideSpec) {
  const { env, threadId, session } = spec;
  return {
    kind: 'prompt',
    name: spec.side.prompt as string,
    async run(input: { prompt: string; lastMessageId: string | undefined }, turnStep: any, onStart: (turn: { cancel(reason: string): void }) => void): Promise<TurnResult> {
      let agent = spec.agent;
      const side = spec.side;
      let stepsRun = 0;
      let output = '';
      for (;;) {
        const prompt = agent === spec.agent ? spec.agent.module.prompts[side.prompt] : promptOf(agent);
        if (!prompt) return { outcome: 'failed', reason: 'unknown_prompt', diagnostic: `${agent.id}'s working side names a prompt its module does not export`, output };
        stepsRun += 1;

        // 1. Drain the queue: messages queued while the session ran.
        const drained = spec.drain();
        if (drained.length) {
          const queued = await env.core.startStep(threadId, { session, messages: drained, detail: { kind: 'queued', turnStep: turnStep.id } });
          await env.core.endStep(threadId, queued.id, { outcome: 'completed' });
        }

        // 2. Assemble the context.
        const offered = offeredTools(spec, prompt);
        const { request, record } = await assemble(spec, prompt, offered);

        // 3. Call the model. Its record is started before the call.
        const model = await env.core.startStep(threadId, { session, context: record, detail: { kind: 'model', step: stepsRun, agent: agent.id, turnStep: turnStep.id } });
        const answer = await runStructuredTurn(env, {
          launch: spec.launch, prompt: request, schema: ANSWER_SCHEMA, threadId, contextId: spec.contextId,
          lastMessageId: input.lastMessageId, outputName: model.id, onStart,
        });
        if (!answer.ok) {
          await env.core.endStep(threadId, model.id, { outcome: answer.result.outcome, detail: { kind: 'model', step: stepsRun, reason: answer.result.reason, diagnostic: answer.result.diagnostic } });
          return { ...answer.result, output };
        }
        const calls: ToolCall[] = Array.isArray(answer.answer?.toolCalls) ? answer.answer.toolCalls : [];
        output = typeof answer.answer?.text === 'string' ? answer.answer.text : '';

        // 7's conditions are known once the answer is: an answer with no
        // tool call ends the turn; maxSteps ends it at its count.
        const stop = !calls.length ? (side.stopOnResponse ? 'response' : null)
          : (side.maxSteps && stepsRun >= side.maxSteps ? 'max-steps' : null);
        const endsTurn = !calls.length || stop === 'max-steps';

        // 4. Persist the response.
        await env.core.endStep(threadId, model.id, {
          outcome: 'completed',
          messages: [{ role: 'agent', messageId: crypto.randomUUID(), text: output }],
          toolCalls: calls,
          detail: { kind: 'model', step: stepsRun, agent: agent.id, turnStep: turnStep.id },
          ...(endsTurn && stop ? { stop } : {}),
        });

        // 5 and 6. Execute the tool calls, persisting each result before the
        // next call.
        let handoff: string | null = null;
        await executeToolCalls(calls, {
          state: spec.state,
          caller: { agentId: agent.id, threadId, session },
          offered,
          handoff: id => { handoff = id; },
          runPromptTool: async (toolPrompt, args) => {
            const ran = await runStructuredTurn(env, {
              launch: spec.launch,
              prompt: [interpolate(String(toolPrompt.prompt ?? ''), args || {}), '', '## ARGUMENTS', JSON.stringify(args ?? {})].join('\n'),
              schema: toolPrompt.outputSchema || { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
              threadId, contextId: spec.contextId, outputName: `${model.id}-${toolPrompt.name}`, onStart,
            });
            if (!ran.ok) throw new Error(`the prompt tool "${toolPrompt.name}" failed: ${ran.result.reason || ran.result.outcome}`);
            return ran.answer;
          },
        }, {
          started: (call, index) => env.core.startStep(threadId, { session, toolCalls: [call], detail: { kind: 'tool', step: stepsRun, index, name: call.name } }),
          ended: async (rec, result: ToolResult) => {
            await env.core.endStep(threadId, rec.id, { outcome: 'completed', toolResults: [result], detail: { ...rec.detail, status: result.status } });
          },
        });

        // 7. Evaluate the stop conditions.
        if (endsTurn) return { outcome: 'completed', output };
        // A handoff gives the thread's later steps to the agent it names,
        // which runs its own prompt under this side's stop conditions.
        if (handoff) agent = spec.catalog.agent(handoff) ?? agent;
      }
    },
  };
}
