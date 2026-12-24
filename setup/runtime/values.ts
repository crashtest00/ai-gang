// A thread's own values (Agent Runtime REQ-11; CP-25 to CP-31): the
// `getValue` and `setValue` of the thread's ThreadState, backed by Core's
// per-thread store, which survives process restarts and runtime redeploys.
//
// - A value `setValue` writes is visible to every later `getValue` (CP-26):
//   each call is one Core request, answered before it returns, and nothing
//   is cached here.
// - Each thread has its own key space (CP-27): every call names this thread,
//   and Core refuses a thread of another project.
// - A value round-trips with JSON-equivalent structure (CP-28): it is sent as
//   its JSON form, so what is read back is what JSON keeps of it.
// - An unset key reads as `null` (CP-29), and `setValue(key, null)` or
//   `setValue(key, undefined)` deletes the key (CP-30).
// - Nothing copies a value between threads (CP-31): a child thread starts
//   with an empty store (setup/runtime/subagents.ts creates it with none).
import type { CoreClient } from './core-client.ts';

export interface ThreadValues {
  getValue(key: string): Promise<unknown>;
  setValue(key: string, value: unknown): Promise<void>;
}

function checkKey(key: string): void {
  if (typeof key !== 'string' || key === '') throw new TypeError('a value key must be a non-empty string');
}

export function threadValues(core: CoreClient, threadId: string): ThreadValues {
  return {
    async getValue(key) {
      checkKey(key);
      const value = await core.getValue(threadId, key);
      return value === undefined ? null : value;
    },
    async setValue(key, value) {
      checkKey(key);
      if (value === null || value === undefined) {
        await core.deleteValue(threadId, key);
        return;
      }
      const json = JSON.stringify(value);
      if (json === undefined) throw new TypeError(`the value for "${key}" has no JSON form`);
      await core.setValue(threadId, key, JSON.parse(json));
    },
  };
}
