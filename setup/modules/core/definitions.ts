// The core module's definitions: the Refinement Agent, and the three profiles
// of one software-engineer definition (Backend, Frontend and DevOps). The two
// PM Agents are non-standard agents, declared in package.json with the PRD's
// test they meet, and have no definition here.
//
// Named exports, read by discovery and by the dispatch:
//   agents   - each entry agent's id to its defineAgent object;
//   prompts  - each prompt's name to its definePrompt object. An agent's
//              working side names its prompt (sideA.prompt). A profile-built
//              prompt is named `<definition>.<profile>`, so the part before
//              the dot is the definition and the part after is the profile.
import {
  composePrompt,
  defineAgent,
  definePrompt,
  readInstructions,
} from './define.ts';
import type { AgentDefinition, PromptBase, PromptDefinition } from './define.ts';
import { scriptTools } from './tools.ts';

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

// The two commons skills every session installs today.
const COMMONS_SKILLS = ['a2a-submit', 'comment-threads'];

// A single-turn session ends on a text response with no tool call.
function workingSide(promptName: string) {
  return { prompt: promptName, stopOnResponse: true };
}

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

function entryAgent(id: string, title: string, description: string, promptName: string): AgentDefinition {
  return defineAgent({
    name: id,
    title,
    description,
    sideA: workingSide(promptName),
    sideB: { human: true },
    hooks: [],
  });
}

export const agents: Record<string, AgentDefinition> = {
  'refinement-agent': entryAgent(
    'refinement-agent',
    'Refinement Agent',
    'Decomposes an implementation-ready story into subtasks and assigns each to the agent role required to implement it.',
    'refinement',
  ),
  'backend-agent': entryAgent(
    'backend-agent',
    'Backend Agent',
    'Implements APIs, business logic, and data persistence.',
    'software-engineer.backend',
  ),
  'frontend-agent': entryAgent(
    'frontend-agent',
    'Frontend Agent',
    'Implements UI, components, styling, and client-side logic.',
    'software-engineer.frontend',
  ),
  'devops-agent': entryAgent(
    'devops-agent',
    'DevOps Agent',
    'Owns pipelines, infrastructure, and deployment configuration.',
    'software-engineer.devops',
  ),
};
