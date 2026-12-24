// `ThreadState.decide()` (Agent Runtime REQ-10; CP-05, CP-06): decision
// inference by the runtime's decision provider, the specification's
// decisions page's `decide()`, not a question to a person. The provider runs
// one structured turn (setup/runtime/prompt-side.ts): every harness tool
// removed and the decision's schema as the answer's form. It is callable
// whether or not a step is running on the thread, that is, also when
// `state.execution` is `null` (CP-06).
//
// The request and its result are persisted on the thread as one record,
// started before the turn with the request and ended with the result, so
// both are readable through Core's API.
import fs from 'node:fs';
import { BINDING_TABLES } from './launch.ts';
import type { Launch } from './launch.ts';
import { runStructuredTurn } from './prompt-side.ts';
import type { TurnEnv } from './prompt-side.ts';

export interface DecisionRequest {
  // What is to be decided, given to the model as the turn's prompt.
  prompt: string;
  // The JSON schema the decision's result takes.
  schema: object;
  // A model reference of the binding's model table, or a harness model.
  // Without one, the thread's own model is used.
  model?: string;
}

// A model reference resolves through the binding's model table, as the
// dispatch resolves a prompt's (Agent Definitions REQ-09).
function harnessModel(reference: string | undefined, fallback: string): string {
  if (!reference) return fallback;
  const models = JSON.parse(fs.readFileSync(BINDING_TABLES, 'utf8')).models || {};
  return models[reference] ?? reference;
}

export interface DecideContext {
  env: TurnEnv;
  threadId: string;
  contextId: string;
  agentId: string;
  // The model the thread's agent runs, for a request that names none.
  model: string;
}

export function decider(ctx: DecideContext) {
  return async function decide(request: DecisionRequest): Promise<unknown> {
    if (!request || typeof request.prompt !== 'string' || !request.schema || typeof request.schema !== 'object') {
      throw new TypeError('decide() takes { prompt, schema }');
    }
    const model = harnessModel(request.model, ctx.model);
    const launch: Launch = {
      prompt: '', args: [], env: { VERTAIR_AGENT_ID: ctx.agentId }, agentId: ctx.agentId, model,
      tools: [], skills: [], maxSteps: null, maxSessionTurns: null, pin: null,
    };
    const recorded = { prompt: request.prompt, schema: request.schema, model };
    const record = await ctx.env.core.startStep(ctx.threadId, { detail: { kind: 'decision', request: recorded } });
    const ran = await runStructuredTurn(ctx.env, {
      launch, prompt: request.prompt, schema: request.schema, threadId: ctx.threadId, contextId: ctx.contextId,
      outputName: record.id,
    });
    if (!ran.ok) {
      await ctx.env.core.endStep(ctx.threadId, record.id, {
        outcome: 'failed', detail: { kind: 'decision', request: recorded, reason: ran.result.reason, diagnostic: ran.result.diagnostic },
      });
      throw new Error(`decide() failed: ${ran.result.reason || ran.result.outcome}`);
    }
    await ctx.env.core.endStep(ctx.threadId, record.id, {
      outcome: 'completed', detail: { kind: 'decision', request: recorded, result: ran.answer },
    });
    return ran.answer;
  };
}
