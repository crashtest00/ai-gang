// The core module's definition helpers. They follow the Standard Agent
// Specification v0.2.0 (https://standardagentspec.org/0.2.0/), written here
// as plain TypeScript so no package is installed and nothing is built: Node's
// type stripping loads this file as it stands. The types are documentation,
// since type stripping does not check them; the specification's version pin
// (REQ-13) bounds their drift.
//
// Deviations from specification 0.2.0 (recorded in the build report):
//   - a prompt carries two more properties, `instructions` (an ordered list
//     of module-relative Markdown paths) and `skills` (an ordered list of
//     skill names);
//   - tool names are Vertair's own, in kebab-case, not the specification's
//     snake_case.
import { readFileSync } from 'node:fs';

export type HookId = string;

export interface ParentHookRequirement {
  hook: string;
  reason: string;
  stage?: 'before_parent' | 'after_parent';
}

export interface SessionToolBinding {
  name: string;
  messageProperty?: string;
  attachmentsProperty?: string;
}

export interface HumanSide {
  human: true;
  label?: string;
}

export interface PromptSide {
  prompt: string;
  label?: string;
  subagents?: unknown[];
  stopOnResponse?: boolean;
  stopTool?: string;
  stopToolResponseProperty?: string;
  maxSteps?: number;
  sessionStop?: SessionToolBinding;
  sessionFail?: SessionToolBinding;
  sessionStatus?: SessionToolBinding;
}

export interface HandlerSide {
  handler: string;
  label?: string;
  subagents?: unknown[];
}

// One subagent relationship on a side (the specification's subagents page).
// The runtime runs every property below except `hidden`,
// `parentCommunication: 'explicit'` and hooks, which dispatch refuses
// (Agent Runtime REQ-02's excluded table, REQ-08).
export interface SubagentRelationship {
  agent: string;
  as?: string;
  description?: string;
  maxInstances?: number;
  parentCommunication?: 'implicit' | 'explicit';
  hidden?: boolean;
}

// A handler (the specification's handlers page): a function that takes one
// side's turns, invoked once per inbound message with the thread's state and
// that message. A module exports its handlers as a named record `handlers`,
// from each handler's name to its definition, in its definition file beside
// `agents` and `prompts`; a side's `handler` names an entry of its own
// module's record (Agent Runtime REQ-06).
export interface HandlerDefinition {
  description?: string;
  execute: (state: any, message: any) => Promise<void>;
}

export type SideConfig = HumanSide | PromptSide | HandlerSide;

export interface AgentDefinition<N extends string = string> {
  name: N;
  sideA: SideConfig;
  sideB: SideConfig;
  maxSessionTurns?: number;
  title?: string;
  description?: string;
  icon?: string;
  primary?: boolean;
  exposeAsTool?: boolean;
  toolDescription?: string;
  env?: Record<string, string>;
  hooks?: HookId[];
  parentHooks?: ParentHookRequirement[];
}

export interface PromptDefinition {
  name: string;
  toolDescription: string;
  prompt: string;
  model: string;
  includeChat?: boolean;
  includePastTools?: boolean;
  parallelToolCalls?: boolean;
  toolChoice?: 'auto' | 'none' | 'required';
  requiredSchema?: unknown;
  tools?: unknown[];
  variables?: unknown[];
  env?: Record<string, string>;
  reasoning?: unknown;
  recentImageThreshold?: number;
  hooks?: HookId[];
  // Vertair's two additions to the specification's prompt (REQ-05).
  instructions?: string[];
  skills?: string[];
}

// The properties of the types above that the harness binding accepts, by
// name; every other property, declared above or not, makes dispatch refuse
// the agent. `hooks` is accepted only when empty, and `stopOnResponse` only
// when true. A working side is prompt-backed (`workingSide`) or a handler
// side (`handlerSide`), which carries no stop rule of its own: the agent's
// `maxSessionTurns` is its stop rule (Agent Runtime REQ-06, REQ-08). A side's
// `subagents` are accepted except a relationship that is `hidden`, sets
// `parentCommunication` to `explicit` or declares hooks. Re-read the specification's agents and prompts pages, and this
// list, whenever the pin above moves. ScrumMaster reads this list at dispatch.
export const ACCEPTED_PROPERTIES = Object.freeze({
  agent: Object.freeze(['name', 'title', 'description', 'sideA', 'sideB', 'hooks', 'maxSessionTurns']),
  workingSide: Object.freeze(['prompt', 'label', 'stopOnResponse', 'maxSteps', 'subagents']),
  handlerSide: Object.freeze(['handler', 'label', 'subagents']),
  humanSide: Object.freeze(['human', 'label']),
  prompt: Object.freeze(['name', 'toolDescription', 'prompt', 'model', 'tools', 'hooks', 'instructions', 'skills']),
});

export function defineAgent<T extends AgentDefinition>(definition: T): T {
  return definition;
}

export function definePrompt<T extends PromptDefinition>(definition: T): T {
  return definition;
}

export function defineHandler<T extends HandlerDefinition>(definition: T): T {
  return definition;
}

// The text of the instruction files a prompt names, in order, joined with
// nothing between them. `moduleUrl` is the `import.meta.url` of the file
// that sits at the module's root; each path is relative to that root.
export function readInstructions(moduleUrl: string, paths: string[]): string {
  return paths.map((p) => readFileSync(new URL(p, moduleUrl), 'utf8')).join('');
}

// One definition's shared base and one profile's own part (REQ-05).
export interface PromptBase {
  model: string;
  toolDescription?: string;
  tools?: string[];
  skills?: string[];
  instructions?: string[];
}

export interface Profile {
  toolDescription: string;
  tools?: string[];
  skills?: string[];
  instructions?: string[];
}

// Composes a prompt from a base and one profile: instructions and skills are
// the base's followed by the profile's, tools the union of the two in order.
export function composePrompt(
  name: string,
  moduleUrl: string,
  base: PromptBase,
  profile: Profile,
): PromptDefinition {
  const instructions = [...(base.instructions ?? []), ...(profile.instructions ?? [])];
  const skills = [...(base.skills ?? []), ...(profile.skills ?? [])];
  const tools = [...new Set([...(base.tools ?? []), ...(profile.tools ?? [])])];
  return definePrompt({
    name,
    toolDescription: profile.toolDescription,
    prompt: readInstructions(moduleUrl, instructions),
    model: base.model,
    tools,
    hooks: [],
    instructions,
    skills,
  });
}
