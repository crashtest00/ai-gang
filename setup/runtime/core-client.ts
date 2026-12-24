// The runtime's client of Core's thread routes (Agent Runtime REQ-03). Core's
// database is the thread store: a write counts as persisted when Core's API
// has answered it. Every call carries the project's own token as a bearer
// token; Core derives the project from it, never from the request, and
// refuses a thread of another project with 403.
//
// The routes are the build brief's Core interface:
//   POST   /a2a/tasks/<task>/steps                 record a step's start
//   PATCH  /a2a/tasks/<task>/steps/<step>          record a step's end
//   GET    /a2a/tasks/<task>                       read the thread, with its steps
//   POST, PUT, DELETE /a2a/tasks/<task>/lease      take, renew, release the thread lease
//   GET, PUT, DELETE /a2a/tasks/<task>/values/<k>  a thread's values (REQ-11)
//   POST, DELETE /projects/checkout-lock           the checkout lock (REQ-12)
//   POST   /a2a/tasks/<task>/children              create a child thread (REQ-09)
//   GET    /a2a/threads/<thread>                   read a child thread
import fs from 'node:fs';
import path from 'node:path';

// A refusal or failure answered by Core: its HTTP status, Core's code for it
// (`lease-held`, `duplicate-message`, ...) and the answer's body.
export class CoreError extends Error {
  status: number;
  code: string | null;
  body: any;
  constructor(status: number, code: string | null, message: string, body: any) {
    super(message);
    this.status = status;
    this.code = code;
    this.body = body;
  }
}

// Where the runtime finds the project's token: the project's environment
// carries it in a project container; in the PM Agents container, which runs
// one runtime per project, each project's runtime reads the file named for
// its project in /run/secrets/core/ (REQ-03, coordinator decision C13).
export const TOKEN_ENV = 'VERTAIR_CORE_TOKEN';
export const TOKEN_DIR = '/run/secrets/core';

export function readProjectToken(project: string, env: NodeJS.ProcessEnv = process.env): string {
  if (env[TOKEN_ENV]) return env[TOKEN_ENV] as string;
  const dir = env.VERTAIR_CORE_TOKEN_DIR || TOKEN_DIR;
  const file = path.join(dir, project);
  let token: string;
  try {
    token = fs.readFileSync(file, 'utf8').trim();
  } catch (err: any) {
    throw new Error(`no per-project token for ${project}: ${TOKEN_ENV} is not set and ${file} cannot be read (${err.code || err.message})`);
  }
  if (!token) throw new Error(`no per-project token for ${project}: ${file} is empty`);
  return token;
}

const enc = encodeURIComponent;

export interface CoreClientOptions {
  baseUrl: string;
  token: string;
  timeoutMs?: number;
}

export function createCoreClient({ baseUrl, token, timeoutMs = 15000 }: CoreClientOptions) {
  const base = baseUrl.replace(/\/+$/, '');

  async function call(method: string, route: string, body?: unknown): Promise<any> {
    let response: Response;
    try {
      response = await fetch(`${base}${route}`, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/json',
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err: any) {
      throw new CoreError(0, 'unreachable', `Core ${method} ${route} failed: ${err.message}`, null);
    }
    const text = await response.text();
    let parsed: any = null;
    if (text) {
      try { parsed = JSON.parse(text); } catch { parsed = text; }
    }
    if (!response.ok) {
      const code = parsed && typeof parsed === 'object' ? (parsed.error || null) : null;
      const detail = parsed && typeof parsed === 'object' ? (parsed.message || parsed.detail || code) : parsed;
      throw new CoreError(response.status, code, `Core ${method} ${route} answered ${response.status}: ${detail || ''}`, parsed);
    }
    return parsed;
  }

  const task = (id: string) => `/a2a/tasks/${enc(id)}`;

  return {
    // REQ-03: a step's start, written before its turn is launched. A
    // messageId the thread already has a step for is refused by Core, so a
    // redelivered entry starts no second step: the refusal is returned as
    // `{ duplicate: step }`.
    async startStep(taskId: string, record: Record<string, unknown>): Promise<any> {
      try {
        return await call('POST', `${task(taskId)}/steps`, record);
      } catch (err) {
        if (err instanceof CoreError && err.status === 409 && err.code === 'duplicate-message') {
          return { duplicate: err.body?.step ?? null };
        }
        throw err;
      }
    },
    // REQ-03: a step's end. Core refuses a second end of one step, so a
    // cancelled attempt's late result is never written over its record.
    endStep(taskId: string, stepId: string, record: Record<string, unknown>): Promise<any> {
      return call('PATCH', `${task(taskId)}/steps/${enc(stepId)}`, record);
    },
    // The thread with its steps and messages. A thread Core has no record of
    // yet has no steps.
    async readThread(taskId: string): Promise<any> {
      try {
        return await call('GET', task(taskId));
      } catch (err) {
        if (err instanceof CoreError && err.status === 404) return { id: taskId, steps: [], messages: [] };
        throw err;
      }
    },
    // REQ-05: the thread lease. Take and renew answer the work item's status
    // and its baseline (REQ-13). A lease another flow holds is answered as
    // `{ held: false, holder }`; a renewal of a lease that is no longer this
    // flow's, as `{ lost: true }`.
    async takeLease(taskId: string, holder: string, ttlSeconds: number): Promise<any> {
      try {
        return { held: true, ...(await call('POST', `${task(taskId)}/lease`, { holder, ttlSeconds })) };
      } catch (err) {
        if (err instanceof CoreError && err.status === 409 && err.code === 'lease-held') return { held: false, holder: err.body?.holder ?? null };
        throw err;
      }
    },
    async renewLease(taskId: string, leaseId: string, ttlSeconds: number): Promise<any> {
      try {
        return { held: true, ...(await call('PUT', `${task(taskId)}/lease`, { leaseId, ttlSeconds })) };
      } catch (err) {
        if (err instanceof CoreError && err.status === 409 && err.code === 'lease-lost') return { held: false, lost: true };
        throw err;
      }
    },
    releaseLease(taskId: string, leaseId: string): Promise<any> {
      return call('DELETE', `${task(taskId)}/lease`, { leaseId });
    },
    // REQ-11: a thread's own values. Core answers `null` for an unset key.
    // A PUT's body is the bare JSON value, and a PUT of `null` deletes the
    // key (Core interface, as T1 built it).
    getValue(threadId: string, key: string): Promise<any> {
      return call('GET', `${task(threadId)}/values/${enc(key)}`);
    },
    setValue(threadId: string, key: string, value: unknown): Promise<any> {
      return call('PUT', `${task(threadId)}/values/${enc(key)}`, value === undefined ? null : value);
    },
    deleteValue(threadId: string, key: string): Promise<any> {
      return call('DELETE', `${task(threadId)}/values/${enc(key)}`);
    },
    // REQ-12: the project's checkout lock. It never expires; a lock another
    // thread holds is answered as `{ held: false, threadId }`.
    async takeCheckoutLock(threadId: string, holder: string): Promise<any> {
      try {
        return await call('POST', '/projects/checkout-lock', { threadId, holder });
      } catch (err) {
        if (err instanceof CoreError && err.status === 409 && err.code === 'checkout-locked') return { held: false, threadId: err.body?.threadId ?? null };
        throw err;
      }
    },
    releaseCheckoutLock(lockId: string): Promise<any> {
      return call('DELETE', '/projects/checkout-lock', { lockId });
    },
    // REQ-09: a child thread, with its relationship name and initial
    // arguments; Core takes its project and parent link from the parent.
    createChild(taskId: string, as: string, args: unknown): Promise<any> {
      return call('POST', `${task(taskId)}/children`, { as, arguments: args });
    },
    readChild(threadId: string): Promise<any> {
      return call('GET', `/a2a/threads/${enc(threadId)}`);
    },
  };
}

export type CoreClient = ReturnType<typeof createCoreClient>;
