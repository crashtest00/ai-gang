// The binding's launch, moved into the runtime (Agent Runtime REQ-06,
// REQ-08, REQ-14): `sessionLaunch` and the `## DISPATCH` block's parser,
// moved from setup/subscriber.js, which v10.1 removes with its consumer
// loop. The block gains two optional fields, `Max session turns`
// and `Pin`; each is accepted once, and a block that carries either twice is
// refused as malformed, as every repeated field is.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SKILLS_PATH, skillsArgument } from '../binding/session-skills.ts';

const here = path.dirname(fileURLToPath(import.meta.url));

// Extract the session's prompt text from a kind=TASK envelope's payload, a
// canonical A2A Message: the text Part(s) of `payload.parts`.
export function extractPrompt(payload: any): string | null {
  const parts = payload?.parts;
  if (!Array.isArray(parts)) return null;
  const text = parts.filter((p: any) => p.kind === 'text').map((p: any) => p.text).join('\n\n');
  return text || null;
}

// Every dispatch opens with ScrumMaster's `## DISPATCH` block
// (services/scrummaster/src/prompt.js): its first line is exactly the heading,
// and it ends at the first blank line, so nothing taken from a work item can be
// part of it. It carries the terms ScrumMaster resolved from the agent's
// definition (Agent Definitions REQ-09): the agent's id, the harness model, the
// granted tools, the effective skills and, when set, the step limit, the
// session's turn cap (REQ-08) and the ref a verifier's snapshot is made at
// (REQ-12). One `Name: value` line per field; a list is comma-separated.
export const DISPATCH_HEADING = '## DISPATCH';
const DISPATCH_FIELDS: Record<string, string> = {
  'Agent id': 'agentId',
  Model: 'model',
  Tools: 'tools',
  Skills: 'skills',
  'Max steps': 'maxSteps',
  'Max session turns': 'maxSessionTurns',
  Pin: 'pin',
};
// The two list fields. An empty list is the field's name, a colon and a
// space, then nothing (`Tools: `).
const DISPATCH_LISTS = new Set(['tools', 'skills']);
// Every block carries these, so an absent field is never read as "no
// restriction" or as "the harness's default model".
const DISPATCH_REQUIRED = ['agentId', 'model', 'tools', 'skills'];
// A value goes into an environment variable and a command-line argument, so
// each value, and each name of a list, is one token that cannot be read as an
// option.
const DISPATCH_VALUE = /^[A-Za-z0-9][A-Za-z0-9._:\/@+-]*$/;
const COUNT = /^[1-9][0-9]*$/;
const COUNT_FIELDS = new Set(['maxSteps', 'maxSessionTurns']);

// The binding's tables (setup/binding/tables.json): the tool table maps each
// Vertair tool name to the harness tools that provide it, and is read at every
// launch, so an edit to it takes effect on the next dispatch.
export const BINDING_TABLES = path.join(here, '..', 'binding', 'tables.json');

export function readToolTable(file: string = BINDING_TABLES): Record<string, string[]> {
  const tables = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!tables.tools || typeof tables.tools !== 'object') throw new Error(`${file} has no tool table`);
  return tables.tools;
}

// The harness tools a session runs without: every harness tool the tool table
// maps to a Vertair name the grant does not hold. A harness tool the table
// does not map stays.
function removedHarnessTools(granted: string[], toolTable: Record<string, string[]>): string[] {
  const removed: string[] = [];
  for (const [name, harnessTools] of Object.entries(toolTable)) {
    if (granted.includes(name)) continue;
    for (const tool of harnessTools) if (!removed.includes(tool)) removed.push(tool);
  }
  return removed;
}

export interface Launch {
  prompt: string;
  args: string[];
  env: Record<string, string>;
  agentId: string;
  model: string;
  tools: string[];
  skills: string[];
  maxSteps: number | null;
  maxSessionTurns: number | null;
  pin: string | null;
}

// The binding's launch (Agent Definitions REQ-09; Agent Migration REQ-12):
// from the dispatch prompt, the prompt the session is given (the block
// removed), the harness's arguments, the environment the block adds, and the
// skills the session is given. The model is passed on every
// launch; a tool the grant lacks is removed by the harness's removal flag, in
// its `=` form so the list cannot swallow the arguments after it; a step
// limit becomes the harness's turn flag. `Max session turns` counts the
// runtime's own turns across a session, so it becomes no harness argument
// (REQ-08); `Pin` is read by the runtime's verifier snapshot (REQ-12) and is
// no harness argument either. Throws, and nothing is launched, when the
// prompt has no block or the block is malformed.
export function sessionLaunch(prompt: string, toolTable: Record<string, string[]> = readToolTable()): Launch {
  const lines = prompt.split('\n');
  if (lines[0] !== DISPATCH_HEADING) {
    throw new Error(`the prompt does not open with a ${DISPATCH_HEADING} block, so its session has no definition to run`);
  }
  const fields: Record<string, any> = {};
  let end = 1;
  for (; end < lines.length && lines[end] !== ''; end += 1) {
    const match = /^([^:]+): (.*)$/.exec(lines[end]);
    const key = match && DISPATCH_FIELDS[match[1]];
    if (!match || !key || fields[key] !== undefined) throw new Error(`malformed ${DISPATCH_HEADING} line: "${lines[end]}"`);
    if (DISPATCH_LISTS.has(key)) {
      const names = match[2] === '' ? [] : match[2].split(/ *, */);
      if (!names.every(name => DISPATCH_VALUE.test(name))) {
        throw new Error(`malformed ${DISPATCH_HEADING} value for "${match[1]}": "${match[2]}"`);
      }
      fields[key] = names;
    } else {
      const valid = COUNT_FIELDS.has(key) ? COUNT : DISPATCH_VALUE;
      if (!valid.test(match[2])) throw new Error(`malformed ${DISPATCH_HEADING} value for "${match[1]}": "${match[2]}"`);
      fields[key] = match[2];
    }
  }
  if (end >= lines.length) throw new Error(`${DISPATCH_HEADING} block is not followed by a prompt`);
  for (const key of DISPATCH_REQUIRED) {
    if (fields[key] === undefined) {
      const name = Object.keys(DISPATCH_FIELDS).find(field => DISPATCH_FIELDS[field] === key);
      throw new Error(`${DISPATCH_HEADING} block has no "${name}" line`);
    }
  }
  const removed = removedHarnessTools(fields.tools, toolTable);
  const maxSteps = fields.maxSteps ? Number(fields.maxSteps) : null;
  return {
    prompt: lines.slice(end + 1).join('\n'),
    args: [
      '--print',
      '--dangerously-skip-permissions',
      '--model', fields.model,
      ...(removed.length ? [`--disallowedTools=${removed.join(',')}`] : []),
      ...(maxSteps ? ['--max-turns', String(maxSteps)] : []),
      '-',
    ],
    env: { VERTAIR_AGENT_ID: fields.agentId },
    agentId: fields.agentId,
    model: fields.model,
    tools: fields.tools,
    skills: fields.skills,
    maxSteps,
    maxSessionTurns: fields.maxSessionTurns ? Number(fields.maxSessionTurns) : null,
    pin: fields.pin ?? null,
  };
}

// The structured turn's launch: the dispatch's model, every harness tool
// removed, the answer's schema, and JSON output. The prompt is on standard
// input (`-`), after every flag that takes a list of values.
export function structuredLaunch(base: Launch, schema: object): Launch {
  return {
    ...base,
    args: ['--print', '--tools', '', '--output-format', 'json', '--json-schema', JSON.stringify(schema), '--model', base.model, '-'],
    tools: [],
    skills: [],
    maxSteps: null,
  };
}

// The launch of a session that finds its own dispatch's skills (Concurrent
// Sessions REQ-04): the snapshot's effective skills are copied into a folder
// of their own inside the dispatch directory, laid out and named to the
// harness as the binding says (setup/binding/session-skills.ts). The folder is
// no other session's and is removed with the dispatch directory.
export function launchWithSkills(launch: Launch, snapshot: { dispatchDir: string; commonsDir: string }): Launch {
  const folder = path.join(snapshot.dispatchDir, 'session-skills');
  const to = path.join(folder, SKILLS_PATH);
  const from = path.join(snapshot.commonsDir, 'skills');
  fs.mkdirSync(to, { recursive: true });
  if (fs.existsSync(from)) fs.cpSync(from, to, { recursive: true, dereference: true });
  return { ...launch, args: [...launch.args.slice(0, -1), skillsArgument(folder), ...launch.args.slice(-1)] };
}

// Removes the skills an earlier version kept in this user's home, where the
// harness would show them to every session beside the session's own. The
// runtime calls it once, at start-up.
export function removeHomeSkills(home: string = os.homedir()): void {
  fs.rmSync(path.join(home, SKILLS_PATH), { recursive: true, force: true });
}

// PM Agents REQ-23. In the PM Agents container every agent has a user of its
// own, named for its id, and only that user can read the agent's library
// credential. A session there runs as its agent's user, through the launcher
// this variable names (services/pm-agents/session), by sudo; this process's
// own user, which may run the launcher as each agent, never runs a session.
// Without the variable, as in every project container, the harness starts
// directly, or, for a verifier, behind `prefix`, which starts it as the
// verifier's own user (setup/runtime/verifier-user.ts).
export function sessionCommand(
  launch: Launch, launcher: string = process.env.VERTAIR_SESSION_LAUNCHER || '', prefix: string[] = [],
): { file: string; args: string[] } {
  if (prefix.length) return { file: prefix[0], args: [...prefix.slice(1), 'claude', ...launch.args] };
  if (!launcher) return { file: 'claude', args: launch.args };
  return { file: 'sudo', args: ['-n', '-u', launch.agentId, '--', launcher, 'claude', ...launch.args] };
}
