// The Archivist module's definition: one entry agent, `archivist-agent`, in
// the Standard Agent Specification's TypeScript form (Archivist Agent REQ-01).
//
// Named exports, read by discovery and by the dispatch:
//   agents   - the entry agent's id to its defineAgent object;
//   prompts  - the prompt's name to its definePrompt object. The agent's
//              manifest entry names it (`prompt`, decision C11), because a
//              handler side names none;
//   handlers - the handler the working side names. A side's handler resolves
//              only within its own module's package, so the record lists
//              `harness_turn`, imported from the core module.
import { defineAgent, definePrompt, readInstructions } from '../core/define.ts';
import type { AgentDefinition, PromptDefinition } from '../core/define.ts';
import { HARNESS_TURN, handlers as coreHandlers } from '../core/handlers.ts';
import { scriptTools } from './tools.ts';

export const handlers = {
  [HARNESS_TURN]: coreHandlers[HARNESS_TURN],
};

const STANDARD_MODEL = 'standard';

// The capabilities the Archivist requests, then the commons submission
// and memory tools, then its four fetch tools. It requests neither `search-web` nor
// `request-artifact` nor `thread-state`.
const REQUESTED_TOOLS = [
  'read-file',
  'search-files',
  'edit-file',
  'write-file',
  'run-shell',
  'fetch-web',
  'a2a-submit',
  'memory-query',
  ...scriptTools.map((tool) => tool.name),
];

// The stop rule: three session turns (REQ-01). A handler side declares neither
// `stopOnResponse` nor `maxSteps`.
const MAX_SESSION_TURNS = 3;

const archivistPrompt = definePrompt({
  name: 'archivist',
  toolDescription: "Archives an article verbatim into the project's research folder, triages it, and runs the research sweep before a PRD.",
  prompt: readInstructions(import.meta.url, ['./archivist.md']),
  model: STANDARD_MODEL,
  tools: REQUESTED_TOOLS,
  hooks: [],
  instructions: ['./archivist.md'],
  skills: ['a2a-submit', 'memory-query'],
});

export const prompts: Record<string, PromptDefinition> = {
  [archivistPrompt.name]: archivistPrompt,
};

export const agents: Record<string, AgentDefinition> = {
  'archivist-agent': defineAgent({
    name: 'archivist-agent',
    title: 'Archivist Agent',
    description: "Archives an article verbatim into the project's research folder with its triage entry, and lists the archived articles that bear on a subject.",
    sideA: { handler: HARNESS_TURN },
    sideB: { human: true },
    maxSessionTurns: MAX_SESSION_TURNS,
    hooks: [],
  }),
};
