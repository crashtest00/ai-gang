// The Quality Engineer module's definition (Quality Engineer REQ-01, REQ-03,
// REQ-06, REQ-07): one entry agent, an independent verifier that reads and
// runs a change and never edits it.
//
// Named exports, read by discovery and by the dispatch:
//   agents   - the entry agent's id to its defineAgent object;
//   prompts  - its prompt's name to its definePrompt object. The manifest
//              entry names the prompt (`prompt`, coordinator decision C11);
//   handlers - `qe_turn`, the working side's handler (handlers.ts).
import { defineAgent, definePrompt, readInstructions } from '../core/define.ts';
import type { AgentDefinition, PromptDefinition } from '../core/define.ts';
import { QE_TURN, handlers } from './handlers.ts';
import { scriptTools } from './tools.ts';

export { handlers };

const INSTRUCTIONS = ['./instructions/quality-engineer-agent.md'];

// REQ-03: it reads and runs, and requests neither edit-file nor write-file.
// Its step runs as a verifier in a snapshot with no remote and no repository
// credential (Agent Runtime REQ-12), which is what keeps it from changing the
// code; run-shell runs the project's tests and its script tool.
const TOOLS = ['read-file', 'search-files', 'run-shell', 'fetch-web', 'memory-query', ...scriptTools.map((tool) => tool.name)];

const qualityEngineerPrompt = definePrompt({
  name: 'quality-engineer',
  toolDescription: 'Verifies a change against a story\'s acceptance criteria and reports one verdict with proof per criterion.',
  prompt: readInstructions(import.meta.url, INSTRUCTIONS),
  model: 'standard',
  tools: TOOLS,
  hooks: [],
  instructions: INSTRUCTIONS,
  // REQ-06: the method is a skill, versioned with the dispatch's other parts.
  // `memory-query` is the commons skill every agent has (Agent Memory Query REQ-13).
  skills: ['quality-engineer', 'memory-query'],
});

export const prompts: Record<string, PromptDefinition> = {
  [qualityEngineerPrompt.name]: qualityEngineerPrompt,
};

export const agents: Record<string, AgentDefinition> = {
  'quality-engineer-agent': defineAgent({
    name: 'quality-engineer-agent',
    title: 'Quality Engineer Agent',
    description: 'Verifies a pull request or the dev branch against a story\'s written acceptance criteria and reports one verdict with proof per criterion.',
    // REQ-07: a handler side, so no stopOnResponse or maxSteps; the agent's
    // maxSessionTurns is its stop rule.
    sideA: { handler: QE_TURN },
    sideB: { human: true },
    maxSessionTurns: 3,
    hooks: [],
  }),
};
