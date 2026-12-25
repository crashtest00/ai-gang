// The runtime's test module (setup/runtime/test/, setup/runtime/conformance/).
// Its agents exercise each side the runtime runs (Agent Runtime REQ-06), the
// four tool kinds (REQ-07), subagents (REQ-09), decide() (REQ-10) and values
// (REQ-11). No defineTool exists in the core module, so this module declares
// its function tools as plain objects of that shape.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { defineAgent, defineHandler, definePrompt } from '../../../../../modules/core/define.ts';
import { threadDir } from '../../../../thread-dir.ts';
import memoryQuery from '../../../../../commons/tools/memory-query.js';

const prompt = (name: string, text: string, tools: string[] = []) => definePrompt({
  name, toolDescription: `Runs ${name}.`, prompt: text, model: 'standard', tools, hooks: [], instructions: [], skills: [],
});

const handlerAgent = (name: string, handler: string, extra: Record<string, unknown> = {}) => defineAgent({
  name, title: name, description: `${name}, a test agent.`,
  sideA: { handler, ...extra }, sideB: { human: true }, hooks: [],
} as any);

const promptAgent = (name: string, promptName: string, side: Record<string, unknown> = {}, agent: Record<string, unknown> = {}) => defineAgent({
  name, title: name, description: `${name}, a test agent.`,
  sideA: { prompt: promptName, ...side }, sideB: { human: true }, hooks: [], ...agent,
} as any);

const TOOLS = ['add-numbers', 'fail-tool', 'summarize', 'handoff-agent', 'ask-decision', 'set-value', 'memory-query', 'show-context'];

export const prompts = {
  turn: prompt('turn', 'You run one harness turn.'),
  'prompt-agent': prompt('prompt-agent', 'You are the prompt agent of {{project}}.', TOOLS),
  'steps-agent': prompt('steps-agent', 'You are the steps agent.', ['add-numbers']),
  handoff: prompt('handoff', 'You are the handoff agent.', ['add-numbers', 'memory-query']),
  summarize: prompt('summarize', 'Summarize {{subject}}.'),
};

export const agents = {
  'backend-agent': handlerAgent('backend-agent', 'harness_turn'),
  'frontend-agent': handlerAgent('frontend-agent', 'harness_turn'),
  // A PM Agent's dispatch in the PM Agents container, where the session runs
  // through the launcher as the agent's own user (checkout.test.js).
  'pm-agent': handlerAgent('pm-agent', 'harness_turn'),
  'prompt-agent': promptAgent('prompt-agent', 'prompt-agent', {
    stopOnResponse: true,
    subagents: [{ agent: 'child-agent', as: 'helper', maxInstances: 1 }],
  }),
  'steps-agent': promptAgent('steps-agent', 'steps-agent', { maxSteps: 2 }),
  'handoff-agent': promptAgent('handoff-agent', 'handoff', { stopOnResponse: true }, { exposeAsTool: true }),
  'child-agent': handlerAgent('child-agent', 'child_turn'),
  'decide-agent': handlerAgent('decide-agent', 'decide_turn'),
  'values-agent': handlerAgent('values-agent', 'values_turn'),
  'throwing-agent': handlerAgent('throwing-agent', 'throwing_turn'),
};

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const DECISION = { type: 'object', properties: { choice: { type: 'string' } }, required: ['choice'] };

export const handlers = {
  // The agent's prompt as one harness turn, as the core module's will.
  harness_turn: defineHandler({
    description: 'Runs the agent\'s prompt as one harness turn.',
    async execute(state) { await state.execution.runHarnessTurn(); },
  }),
  // A child: records the attachments it was given, writes one of its own and
  // answers with it. `AFTER THE PARENT` in its message makes it wait first,
  // until the conformance driver has marked its parent's session as settled.
  child_turn: defineHandler({
    description: 'A subagent that answers with an attachment.',
    async execute(state, message) {
      const parent = await state.parent();
      if (message.text.startsWith('AFTER THE PARENT')) {
        const settled = path.join(os.tmpdir(), `settled-${parent.id}`);
        while (!fs.existsSync(settled)) await sleep(20);
      }
      const dir = threadDir(state.threadId).attachments;
      const given = message.text.split('\n').filter((line: string) => line.startsWith('/'));
      fs.writeFileSync(path.join(dir, 'seen.json'), JSON.stringify({
        given: given.map((p: string) => ({ path: p, text: fs.readFileSync(p, 'utf8') })),
        parentId: parent?.id ?? null,
        shared: await state.getValue('shared'),
      }));
      fs.writeFileSync(path.join(dir, 'result.txt'), `result of ${state.threadId}`);
      state.execution.respond({ text: `child ${state.threadId} done`, attachments: ['result.txt', 'seen.json'] });
    },
  }),
  // decide() with a running step, then, once the step has ended and
  // state.execution is null, decide() again.
  decide_turn: defineHandler({
    description: 'Decides twice: during its step and after it.',
    async execute(state) {
      const during = await state.decide({ prompt: 'DECIDE during', schema: DECISION });
      await state.setValue('during', { result: during, execution: state.execution !== null });
      setTimeout(async () => {
        const after = await state.decide({ prompt: 'DECIDE after', schema: DECISION });
        await state.setValue('after', { result: after, execution: state.execution });
      }, 50);
    },
  }),
  // Values: the message is a JSON list of operations, and the handler
  // answers with what each get read.
  values_turn: defineHandler({
    description: 'Runs value operations.',
    async execute(state, message) {
      const ops = JSON.parse(message.text.split('\n').at(-1));
      const read: unknown[] = [];
      for (const op of ops) {
        if (op.op === 'set') await state.setValue(op.key, op.value);
        else if (op.op === 'unset') await state.setValue(op.key, undefined);
        else read.push(await state.getValue(op.key));
      }
      await state.setValue('__read', read.length ? read : null);
      state.execution.respond({ text: JSON.stringify(read) });
    },
  }),
  throwing_turn: defineHandler({
    description: 'Throws.',
    async execute() { throw new Error('the handler threw'); },
  }),
};

export const tools = {
  'add-numbers': {
    description: 'Adds a and b.',
    async execute(_state: unknown, args: { a: number; b: number }) { return { status: 'success', result: args.a + args.b }; },
  },
  'fail-tool': {
    description: 'Throws.',
    async execute() { throw new Error('fail-tool threw'); },
  },
  'set-value': {
    description: 'Sets one of the thread\'s values.',
    async execute(state: any, args: { key: string; value: unknown }) { await state.setValue(args.key, args.value); return { status: 'success', result: null }; },
  },
  // The shared tool's function form (Agent Memory Query REQ-01).
  'memory-query': { description: 'Asks Memory a question.', execute: memoryQuery.execute },
  // What the runtime passed as the call's context (Agent Memory Query REQ-02).
  'show-context': {
    description: 'Answers with its call context.',
    async execute(_state: unknown, _args: unknown, context: unknown) { return { status: 'success', result: context }; },
  },
  // A function tool that calls decide() from a prompt-backed side's step.
  'ask-decision': {
    description: 'Asks the decision provider.',
    async execute(state: any) { return { status: 'success', result: await state.decide({ prompt: 'DECIDE tool', schema: DECISION }) }; },
  },
};
