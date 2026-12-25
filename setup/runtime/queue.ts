// The runtime's queue (Agent Runtime REQ-04; CP-04, CP-10, CP-11). The
// runtime consumes ScrumMaster's existing agent streams, whose durability is
// kept as built: an entry is acknowledged after its handler returns, and
// reclaimed after the stream's lease if its consumer dies
// (setup/commons/tools/streams.js).
//
// Entries for one thread are taken in stream order. An entry for a thread
// whose step is running waits behind it, so the running step completes
// unchanged and the waiting entry's message is the input of the thread's next
// step: for a handler side, the first turn of the new session its dispatch
// starts. The handler returns normally after a failed turn, so the stream
// does not redeliver the entry (REQ-13); it throws only when the dispatch
// could not be settled in Core, which leaves the entry pending.

import { CoreError } from './core-client.ts';

export function createQueue({ project, runDispatch }: { project: string; runDispatch(envelope: any): Promise<void> }) {
  const threads = new Map<string, Promise<void>>();

  return async function handleEntry(envelope: any): Promise<void> {
    if (envelope.project !== project) {
      const err: any = new Error(
        `task envelope declares project "${envelope.project}", does not match this runtime's project "${project}"`,
      );
      err.permanent = true;
      throw err;
    }
    const threadId = envelope.taskId;
    const previous = threads.get(threadId) || Promise.resolve();
    const run = previous.then(() => runDispatch(envelope));
    const tail = run.catch(() => {});
    threads.set(threadId, tail);
    try {
      await run;
    } catch (err) {
      // REQ-03: Core refuses a thread that is not this project's (403) or a
      // token it does not accept (401). Retrying cannot change the answer, so
      // the entry is given up at once: reported failed (Concurrent Sessions
      // REQ-10), then sent to the dead-letter stream. Nothing was run.
      if (err instanceof CoreError && (err.status === 401 || err.status === 403)) {
        console.error(`[runtime] ${envelope.messageId} on ${threadId} was refused by Core (${err.message}); dead-lettering it, nothing ran`);
        (err as any).permanent = true;
      }
      throw err;
    } finally {
      if (threads.get(threadId) === tail) threads.delete(threadId);
    }
  };
}
