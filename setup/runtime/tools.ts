// The installed modules as the runtime reads them, and the tools a
// prompt-backed side calls (Agent Runtime REQ-06, REQ-07; CP-12 to CP-14).
//
// The catalog. Each module under the modules directory is a package whose
// manifest's `vertair.agents` names its entry agents, each with the
// definition file that exports its records by name: `agents`, `prompts`,
// `handlers` and `tools` (Agent Definitions REQ-01; the specification's
// packaging page). A side's `handler` resolves only in its own module's
// `handlers` record: a handler is not an entry point, so another module's is
// never resolved (REQ-06).
//
// The tools. A prompt-backed side is offered four kinds of tool (CP-14):
//   - a function tool, the `tools` record's object of a module, declared as
//     the specification's defineTool declares one: `{ description, args?,
//     execute(state, args, context) }`, whose execute answers
//     `{ status, result }`. The context names the caller: the agent whose
//     prompt is running, the thread and the runtime's session (Agent Memory
//     Query REQ-02);
//   - a prompt tool, a module's prompt, run as one structured turn;
//   - an agent handoff tool, an agent whose definition sets `exposeAsTool`,
//     which hands the thread's later steps to that agent;
//   - the lifecycle tools the runtime injects for each non-hidden subagent
//     relationship (setup/runtime/subagents.ts).
// Tool calls run one at a time, in the order the model returned them, and
// each result is persisted before the next call starts (CP-12). A tool that
// throws answers an error result: the step goes on (CP-13).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// The modules directory, as setup/channel-suffixes.js reads it: the one
// VERTAIR_MODULES_PATH names, else setup/modules beside the runtime
// (/agent-docs/modules in every container).
function modulesPath(env: NodeJS.ProcessEnv): string {
  return env.VERTAIR_MODULES_PATH || path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'modules');
}

export interface ModuleRecord {
  name: string;
  dir: string;
  agents: Record<string, any>;
  prompts: Record<string, any>;
  tools: Record<string, any>;
  handlers: Record<string, any>;
}

export interface AgentRecord {
  id: string;
  module: ModuleRecord;
  entry: any;
  // The agent's defineAgent object; null for a non-standard agent, which has
  // a manifest entry only (Agent Definitions REQ-12).
  definition: any | null;
}

export type ToolKind = 'function' | 'prompt' | 'handoff' | 'lifecycle';

export interface ToolEntry {
  name: string;
  kind: ToolKind;
  description: string;
  module?: ModuleRecord;
  definition: any;
}

export interface Catalog {
  dir: string;
  modules: ModuleRecord[];
  agent(id: string): AgentRecord | null;
  // A tool an installed module declares: a function tool, a prompt tool or a
  // handoff tool, by the name a prompt's `tools` lists.
  tool(name: string): ToolEntry | null;
}

async function loadModule(dir: string, name: string): Promise<{ module: ModuleRecord; entries: Record<string, any> } | null> {
  const manifestFile = path.join(dir, 'package.json');
  if (!fs.existsSync(manifestFile)) return null;
  const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
  const entries = manifest.vertair?.agents || {};
  const module: ModuleRecord = { name, dir, agents: {}, prompts: {}, tools: {}, handlers: {} };
  const files = [...new Set(Object.values(entries).map((e: any) => e.definition).filter(Boolean))] as string[];
  for (const file of files) {
    const exported = await import(pathToFileURL(path.resolve(dir, file)).href);
    Object.assign(module.agents, exported.agents || {});
    Object.assign(module.prompts, exported.prompts || {});
    Object.assign(module.tools, exported.tools || {});
    Object.assign(module.handlers, exported.handlers || {});
  }
  return { module, entries };
}

async function loadCatalog(dir: string = modulesPath(process.env)): Promise<Catalog> {
  const modules: ModuleRecord[] = [];
  const agents = new Map<string, AgentRecord>();
  const names = fs.readdirSync(dir, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name).sort();
  for (const name of names) {
    const loaded = await loadModule(path.join(dir, name), name);
    if (!loaded) continue;
    modules.push(loaded.module);
    for (const [id, entry] of Object.entries(loaded.entries)) {
      agents.set(id, { id, module: loaded.module, entry, definition: loaded.module.agents[id] ?? null });
    }
  }
  return {
    dir,
    modules,
    agent: id => agents.get(id) ?? null,
    tool(name) {
      for (const module of modules) {
        const fn = module.tools[name];
        if (fn && typeof fn.execute === 'function') {
          return { name, kind: 'function', description: fn.description || '', module, definition: fn };
        }
        const prompt = module.prompts[name];
        if (prompt) return { name, kind: 'prompt', description: prompt.toolDescription || '', module, definition: prompt };
        const agent = module.agents[name];
        if (agent && agent.exposeAsTool === true) {
          return { name, kind: 'handoff', description: agent.description || '', module, definition: agent };
        }
      }
      return null;
    },
  };
}

// One catalog per modules directory for the life of the process: a module
// installed or changed takes effect when the runtime restarts, as the
// registry's does in ScrumMaster.
const catalogs = new Map<string, Promise<Catalog>>();
export function catalog(dir: string = modulesPath(process.env)): Promise<Catalog> {
  if (!catalogs.has(dir)) catalogs.set(dir, loadCatalog(dir));
  return catalogs.get(dir)!;
}

export interface WorkingSide {
  kind: 'handler' | 'prompt';
  side: any;
}

// The agent's working side: the one side that carries `handler` or `prompt`
// (coordinator decision C11, as the resolver picks it).
export function workingSide(agent: AgentRecord): WorkingSide | null {
  const d = agent.definition;
  if (!d) return null;
  for (const side of [d.sideA, d.sideB]) {
    if (side && typeof side.handler === 'string') return { kind: 'handler', side };
    if (side && typeof side.prompt === 'string') return { kind: 'prompt', side };
  }
  return null;
}

// The prompt an agent's working side runs: a prompt-backed side's own, or,
// for a handler side, the one its manifest entry's `prompt` names (C11).
export function promptOf(agent: AgentRecord): any | null {
  const working = workingSide(agent);
  const name = working?.side.prompt ?? agent.entry.prompt;
  return (typeof name === 'string' && agent.module.prompts[name]) || null;
}

// The handler a side names, resolved only in the side's own module (REQ-06).
export function handlerOf(agent: AgentRecord, side: any): any | null {
  const handler = agent.module.handlers[side.handler];
  return handler && typeof handler.execute === 'function' ? handler : null;
}

// ---------------------------------------------------------------------------
// Tool execution
// ---------------------------------------------------------------------------

export interface ToolCall {
  name: string;
  args?: any;
}

export interface ToolResult {
  name: string;
  status: 'success' | 'error';
  result: unknown;
}

// Who makes a call: a function tool's third argument. The agent is the one
// whose prompt runs the step, so after a handoff it is the one that took over.
export interface CallContext {
  agentId: string;
  threadId: string;
  session: string;
}

// What a tool call needs from the step that runs it: the thread's state, the
// caller, the tools offered to this side, a structured turn for a prompt tool,
// and the handoff, which takes effect from the next step.
export interface ToolContext {
  state: any;
  caller: CallContext;
  offered: Map<string, ToolEntry>;
  runPromptTool(prompt: any, args: any): Promise<unknown>;
  handoff(agentId: string): void;
}

const errorResult = (name: string, err: any): ToolResult => ({
  name, status: 'error', result: err instanceof Error ? err.message : String(err),
});

async function executeTool(call: ToolCall, ctx: ToolContext): Promise<ToolResult> {
  const entry = ctx.offered.get(call?.name);
  if (!entry) return errorResult(String(call?.name), `the tool "${call?.name}" is not offered to this side`);
  const args = call.args ?? {};
  try {
    switch (entry.kind) {
      case 'function':
      case 'lifecycle': {
        const answer = await entry.definition.execute(ctx.state, args, ctx.caller);
        const status = answer?.status === 'error' ? 'error' : 'success';
        return { name: entry.name, status, result: answer?.result ?? null };
      }
      case 'prompt':
        return { name: entry.name, status: 'success', result: await ctx.runPromptTool(entry.definition, args) };
      case 'handoff':
        ctx.handoff(entry.name);
        return { name: entry.name, status: 'success', result: { handoff: entry.name } };
    }
  } catch (err) {
    // CP-13: a thrown error is the call's result, and the step goes on.
    return errorResult(entry.name, err);
  }
}

// Runs the calls one at a time in the returned order (CP-12). `persist` is
// called around each call, so a call's result is recorded before the next
// call starts.
export async function executeToolCalls(
  calls: ToolCall[],
  ctx: ToolContext,
  persist: { started(call: ToolCall, index: number): Promise<any>; ended(record: any, result: ToolResult): Promise<void> },
): Promise<ToolResult[]> {
  const results: ToolResult[] = [];
  for (const [index, call] of calls.entries()) {
    const record = await persist.started(call, index);
    const result = await executeTool(call, ctx);
    await persist.ended(record, result);
    results.push(result);
  }
  return results;
}
