import type { ChatEvent } from './api';

/** One line of the conversation the panel shows. */
export type Entry =
  | { kind: 'user'; text: string }
  | { kind: 'assistant'; text: string }
  | { kind: 'tool'; name: string; input: string }
  | { kind: 'error'; message: string }
  | { kind: 'turn-end'; interrupted: boolean };

export interface Transcript {
  entries: Entry[];
  /** True from the person's prompt, or any agent output, until the turn ends or fails. */
  running: boolean;
}

export const emptyTranscript: Transcript = { entries: [], running: false };

/** The person's own prompt, shown at once (the session's stream carries only the agent's events). */
export function withPrompt(t: Transcript, text: string): Transcript {
  return { entries: [...t.entries, { kind: 'user', text }], running: true };
}

/** Folds one event into the conversation: consecutive text chunks become one reply. An unknown type is ignored. */
export function applyEvent(t: Transcript, event: ChatEvent): Transcript {
  const last = t.entries[t.entries.length - 1];
  switch (event.type) {
    case 'text': {
      const chunk = event.text ?? '';
      if (last?.kind === 'assistant') return { entries: [...t.entries.slice(0, -1), { kind: 'assistant', text: last.text + chunk }], running: true };
      return { entries: [...t.entries, { kind: 'assistant', text: chunk }], running: true };
    }
    case 'tool_use':
      return { entries: [...t.entries, { kind: 'tool', name: event.name ?? 'tool', input: event.input ?? '' }], running: true };
    case 'turn_end':
      return { entries: [...t.entries, { kind: 'turn-end', interrupted: event.reason === 'interrupted' }], running: false };
    case 'error':
      return { entries: [...t.entries, { kind: 'error', message: event.message ?? 'The session reported an error.' }], running: false };
    default:
      return t;
  }
}
