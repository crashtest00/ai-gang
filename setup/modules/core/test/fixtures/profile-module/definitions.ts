// A fixture definition with one base and two profiles, built with the core
// module's own helpers (REQ-05).
import { composePrompt, defineAgent } from '../../../define.ts';

const base = {
  model: 'standard',
  tools: ['read-file', 'run-shell'],
  skills: ['a2a-submit'],
  instructions: ['./instructions/base.md'],
};

export const prompts = {
  'fixture.alpha': composePrompt('fixture.alpha', import.meta.url, base, {
    toolDescription: 'Alpha.',
    tools: ['fetch-web', 'read-file'],
    skills: ['comment-threads'],
    instructions: ['./instructions/alpha.md'],
  }),
  'fixture.beta': composePrompt('fixture.beta', import.meta.url, base, {
    toolDescription: 'Beta.',
    tools: ['edit-file'],
    instructions: ['./instructions/beta.md'],
  }),
};

export const agents = {
  'alpha-agent': defineAgent({
    name: 'alpha-agent',
    sideA: { prompt: 'fixture.alpha', stopOnResponse: true },
    sideB: { human: true },
    hooks: [],
  }),
  'beta-agent': defineAgent({
    name: 'beta-agent',
    sideA: { prompt: 'fixture.beta', stopOnResponse: true },
    sideB: { human: true },
    hooks: [],
  }),
};
