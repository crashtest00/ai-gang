// One flow per thread (Agent Runtime REQ-05; CP-01, CP-24): the runtime holds
// the thread's lease in Core for the whole of a step, renews it while the
// step runs and releases it when the step ends, so no thread runs two flows
// at once in any container. A lease another flow holds is waited for.
//
// Each take and renewal answers the work item's status and that status's
// baseline. A status of `cancelled`, or a custom status whose baseline is
// `cancelled`, is a cancel (REQ-13): the lease reports it by calling the
// running turn's cancel(), so a cancel takes effect within one renewal.
import type { CoreClient } from './core-client.ts';
import type { Turn } from './turn.ts';

export interface LeaseTimings {
  leaseRenewMs: number;
  leaseTtlMs: number;
  leaseWaitMs: number;
}

export interface ThreadLease {
  readonly leaseId: string;
  readonly cancelled: boolean;
  readonly lost: boolean;
  watch(turn: Turn | null): void;
  release(): Promise<void>;
}

function isCancel(answer: { status?: string | null; baseline?: string | null }): boolean {
  return answer.status === 'cancelled' || answer.baseline === 'cancelled';
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

export async function takeThreadLease(core: CoreClient, threadId: string, holder: string, timings: LeaseTimings): Promise<ThreadLease> {
  const ttlSeconds = Math.max(1, Math.ceil(timings.leaseTtlMs / 1000));
  let answer: any;
  let waiting = false;
  for (;;) {
    answer = await core.takeLease(threadId, holder, ttlSeconds);
    if (answer.held) break;
    if (!waiting) console.log(`[runtime] Thread ${threadId} is leased by ${answer.holder ?? 'another flow'}; waiting for it`);
    waiting = true;
    await sleep(timings.leaseWaitMs);
  }

  const leaseId: string = answer.leaseId;
  let cancelled = isCancel(answer);
  let lost = false;
  let turn: Turn | null = null;
  let renewing = false;
  let released = false;

  const report = () => {
    if (!turn) return;
    if (cancelled) turn.cancel('cancelled');
    else if (lost) turn.cancel('lease_lost');
  };

  const timer = setInterval(async () => {
    if (renewing || released) return;
    renewing = true;
    try {
      const renewed = await core.renewLease(threadId, leaseId, ttlSeconds);
      if (released) return;
      if (!renewed.held) {
        // The lease ran out or was taken over: another flow may now run on
        // the thread, so this one stops.
        console.error(`[runtime] Lost the lease on thread ${threadId}`);
        lost = true;
      } else if (isCancel(renewed)) {
        if (!cancelled) console.log(`[runtime] Thread ${threadId} is cancelled (status ${renewed.status}, baseline ${renewed.baseline})`);
        cancelled = true;
      }
      report();
    } catch (err: any) {
      console.error(`[runtime] Could not renew the lease on thread ${threadId}: ${err.message}`);
    } finally {
      renewing = false;
    }
  }, timings.leaseRenewMs);
  timer.unref();

  return {
    leaseId,
    get cancelled() { return cancelled; },
    get lost() { return lost; },
    watch(next: Turn | null) {
      turn = next;
      report();
    },
    async release() {
      if (released) return;
      released = true;
      clearInterval(timer);
      try {
        await core.releaseLease(threadId, leaseId);
      } catch (err: any) {
        console.error(`[runtime] Could not release the lease on thread ${threadId}: ${err.message}`);
      }
    },
  };
}
