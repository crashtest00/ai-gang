// The core module's definitions: the Refinement Agent, and the three profiles
// of one software-engineer definition (Backend, Frontend and DevOps). The two
// PM Agents are non-standard agents, declared in package.json with the PRD's
// test they meet, and have no definition here.
//
// Named exports, read by discovery and by the dispatch:
//   agents   - each entry agent's id to its defineAgent object;
//   prompts  - each prompt's name to its definePrompt object. An agent's
//              manifest entry names its prompt (`prompt`, decision C11).
//   handlers - each handler's name to its defineHandler object (handlers.ts);
//   tools    - each function tool's name to its description and `execute`.
// A profile-built prompt is named `<definition>.<profile>`, so the part before
//              the dot is the definition and the part after is the profile.
import {
  composePrompt,
  defineAgent,
  definePrompt,
  readInstructions,
} from './define.ts';
import type { AgentDefinition, PromptBase, PromptDefinition } from './define.ts';
import { HARNESS_TURN, handlers } from './handlers.ts';
import { MEMORY_QUERY, scriptTools } from './tools.ts';

export { handlers };

// The function-tool form of `memory-query`, for a prompt-backed side of any
// module (Agent Memory Query REQ-01). A session runs the same implementation as
// a command. It is loaded at the call, so that a definition can be read where
// the commons are not.
export const tools = {
  'memory-query': {
    description: MEMORY_QUERY,
    async execute(state: any, args: any, context: any) {
      const { execute } = (await import('../../commons/tools/memory-query.js')).default;
      return execute(state, args, context);
    },
  },
};

// The model reference every migrated definition names. The binding's model
// table resolves it to a harness model.
const STANDARD_MODEL = 'standard';

// Every agent requests every capability the binding's tool table names, so
// with no project policy the binding removes no harness tool.
const CAPABILITY_TOOLS = [
  'read-file',
  'edit-file',
  'write-file',
  'search-files',
  'run-shell',
  'fetch-web',
  'search-web',
];
const REQUESTED_TOOLS = [...CAPABILITY_TOOLS, ...scriptTools.map((tool) => tool.name)];

// The commons skills every session of these agents installs.
const COMMONS_SKILLS = ['a2a-submit', 'comment-threads', 'memory-query'];

// Every migrated agent's working side runs its prompt as one harness turn
// (Agent Runtime REQ-06, REQ-14). The side names no prompt: the manifest
// entry's `prompt` field does (coordinator decision C11).
function workingSide() {
  return { handler: HARNESS_TURN };
}

// Each dispatch runs exactly one harness turn today, so each agent's stop rule
// is one session turn (Agent Runtime REQ-14, coordinator decision C6).
const MAX_SESSION_TURNS = 1;

const refinementPrompt = definePrompt({
  name: 'refinement',
  toolDescription: 'Decomposes an implementation-ready story into subtasks and assigns each to an agent role.',
  prompt: readInstructions(import.meta.url, ['./instructions/refinement-agent.md']),
  model: STANDARD_MODEL,
  tools: REQUESTED_TOOLS,
  hooks: [],
  instructions: ['./instructions/refinement-agent.md'],
  skills: COMMONS_SKILLS,
});

const softwareEngineerBase: PromptBase = {
  model: STANDARD_MODEL,
  tools: REQUESTED_TOOLS,
  skills: COMMONS_SKILLS,
  instructions: [],
};

const softwareEngineerProfiles = {
  backend: {
    toolDescription: 'Implements APIs, business logic, and data persistence.',
    instructions: ['./instructions/backend-agent.md'],
  },
  frontend: {
    toolDescription: 'Implements UI, components, styling, and client-side logic.',
    instructions: ['./instructions/frontend-agent.md'],
  },
  devops: {
    toolDescription: 'Owns pipelines, infrastructure, and deployment configuration.',
    instructions: ['./instructions/devops-agent.md'],
  },
};

export const prompts: Record<string, PromptDefinition> = {
  [refinementPrompt.name]: refinementPrompt,
};
for (const [profile, part] of Object.entries(softwareEngineerProfiles)) {
  const name = `software-engineer.${profile}`;
  prompts[name] = composePrompt(name, import.meta.url, softwareEngineerBase, part);
}

function entryAgent(id: string, title: string, description: string): AgentDefinition {
  return defineAgent({
    name: id,
    title,
    description,
    sideA: workingSide(),
    sideB: { human: true },
    maxSessionTurns: MAX_SESSION_TURNS,
    hooks: [],
  });
}

export const agents: Record<string, AgentDefinition> = {
  'refinement-agent': entryAgent(
    'refinement-agent',
    'Refinement Agent',
    'Decomposes an implementation-ready story into subtasks and assigns each to the agent role required to implement it.',
  ),
  'backend-agent': entryAgent(
    'backend-agent',
    'Backend Agent',
    'Implements APIs, business logic, and data persistence.',
  ),
  'frontend-agent': entryAgent(
    'frontend-agent',
    'Frontend Agent',
    'Implements UI, components, styling, and client-side logic.',
  ),
  'devops-agent': entryAgent(
    'devops-agent',
    'DevOps Agent',
    'Owns pipelines, infrastructure, and deployment configuration.',
  ),
};
