// An in-process fake of the build brief's Core interface, which the runtime's
// tests run against; Core's real routes are proved by Core's own tests. It
// keeps every record in memory and answers as Core's thread routes do: a
// bearer token names the project, a thread of another project is refused 403,
// and a refusal is a JSON body `{ error: <code>, message, ...detail }`.
import http from 'node:http';
import crypto from 'node:crypto';

export async function startFakeCore() {
  const tokens = new Map();     // token -> project
  const threads = new Map();    // id -> thread
  const checkout = new Map();   // project -> lock
  const events = [];            // { at, method, path, project, status }
  const hooks = { afterWrite: null };

  const now = () => new Date().toISOString();

  function addProject(project) {
    const token = `tok-${crypto.randomUUID()}`;
    tokens.set(token, project);
    return token;
  }

  function addThread(id, project, extra = {}) {
    const thread = {
      id, project, status: 'in-progress', baseline: 'in-progress', steps: [], lease: null,
      values: new Map(), createdAt: now(), parentId: null, as: null, arguments: null, children: [], ...extra,
    };
    threads.set(id, thread);
    return thread;
  }

  class Refused extends Error {
    constructor(status, code, message, detail = {}) {
      super(message);
      Object.assign(this, { status, code, detail });
    }
  }

  function threadFor(id, project) {
    const thread = threads.get(id);
    if (!thread) throw new Refused(404, 'unknown-thread', `no work item or thread ${id}`);
    if (thread.project !== project) throw new Refused(403, 'other-project', `thread ${id} belongs to another project`);
    return thread;
  }

  const stepView = s => ({ ...s });
  const leaseView = (thread) => ({
    threadId: thread.id, leaseId: thread.lease.leaseId, holder: thread.lease.holder,
    takenAt: thread.lease.takenAt, expiresAt: new Date(thread.lease.expiresAt).toISOString(),
    status: thread.status, baseline: thread.baseline,
  });
  const ttl = body => {
    const seconds = body.ttlSeconds ?? 90;
    if (!Number.isInteger(seconds) || seconds < 1) throw new Refused(400, 'invalid', 'ttlSeconds must be an integer');
    return seconds;
  };
  const threadView = thread => ({
    id: thread.id, project: thread.project, parentId: thread.parentId, as: thread.as, arguments: thread.arguments,
    children: thread.children.map(c => ({ id: c.id, as: c.as, createdAt: c.createdAt })),
    steps: thread.steps.map(stepView), messages: [], values: Object.fromEntries(thread.values),
  });

  function route(method, path, project, body) {
    let m;
    if ((m = /^\/a2a\/tasks\/([^/]+)$/.exec(path)) && method === 'GET') {
      return threadView(threadFor(decodeURIComponent(m[1]), project));
    }
    if ((m = /^\/a2a\/threads\/([^/]+)$/.exec(path)) && method === 'GET') {
      return threadView(threadFor(decodeURIComponent(m[1]), project));
    }
    if ((m = /^\/a2a\/tasks\/([^/]+)\/steps$/.exec(path)) && method === 'POST') {
      const thread = threadFor(decodeURIComponent(m[1]), project);
      if (body.messageId) {
        const existing = thread.steps.find(s => s.messageId === body.messageId);
        if (existing) {
          throw new Refused(409, 'duplicate-message', `thread already has step ${existing.id}`, { step: stepView(existing) });
        }
      }
      const step = {
        id: crypto.randomUUID(), threadId: thread.id, seq: thread.steps.length + 1, session: body.session ?? null,
        messageId: body.messageId ?? null, startedAt: now(), endedAt: null, outcome: null, stop: null,
        messages: body.messages ?? [], toolCalls: body.toolCalls ?? [], toolResults: body.toolResults ?? [],
        context: body.context ?? null, detail: body.detail ?? null,
      };
      thread.steps.push(step);
      return stepView(step);
    }
    if ((m = /^\/a2a\/tasks\/([^/]+)\/steps\/([^/]+)$/.exec(path)) && method === 'PATCH') {
      const thread = threadFor(decodeURIComponent(m[1]), project);
      const step = thread.steps.find(s => s.id === decodeURIComponent(m[2]));
      if (!step) throw new Refused(404, 'unknown-step', 'no such step');
      if (step.endedAt) throw new Refused(409, 'step-ended', 'the step has ended', { step: stepView(step) });
      if (!['completed', 'failed', 'cancelled'].includes(body.outcome)) throw new Refused(400, 'invalid', 'outcome');
      Object.assign(step, {
        outcome: body.outcome, stop: body.stop ?? null, endedAt: now(),
        ...('messages' in body ? { messages: body.messages } : {}),
        ...('toolCalls' in body ? { toolCalls: body.toolCalls } : {}),
        ...('toolResults' in body ? { toolResults: body.toolResults } : {}),
        ...('context' in body ? { context: body.context } : {}),
        ...('detail' in body ? { detail: body.detail } : {}),
      });
      return stepView(step);
    }
    if ((m = /^\/a2a\/tasks\/([^/]+)\/lease$/.exec(path))) {
      const thread = threadFor(decodeURIComponent(m[1]), project);
      const live = thread.lease && thread.lease.expiresAt > Date.now();
      if (method === 'POST') {
        if (!body.holder) throw new Refused(400, 'invalid', 'holder is required');
        if (live) throw new Refused(409, 'lease-held', `leased by ${thread.lease.holder}`, {
          holder: thread.lease.holder, expiresAt: new Date(thread.lease.expiresAt).toISOString(),
        });
        thread.lease = { leaseId: crypto.randomUUID(), holder: body.holder, takenAt: now(), expiresAt: Date.now() + ttl(body) * 1000 };
        return leaseView(thread);
      }
      if (method === 'PUT') {
        if (!live || thread.lease.leaseId !== body.leaseId) throw new Refused(409, 'lease-lost', 'not leased under that id');
        thread.lease.expiresAt = Date.now() + ttl(body) * 1000;
        return leaseView(thread);
      }
      if (method === 'DELETE') {
        if (!thread.lease || thread.lease.leaseId !== body.leaseId) throw new Refused(409, 'lease-lost', 'not leased under that id');
        thread.lease = null;
        return { threadId: thread.id, released: true };
      }
    }
    if ((m = /^\/a2a\/tasks\/([^/]+)\/values\/([^/]+)$/.exec(path))) {
      const thread = threadFor(decodeURIComponent(m[1]), project);
      const key = decodeURIComponent(m[2]);
      if (method === 'GET') return thread.values.has(key) ? thread.values.get(key) : null;
      // The PUT body is the bare JSON value; a PUT of null deletes the key.
      if (method === 'PUT') {
        if (body === null) thread.values.delete(key);
        else thread.values.set(key, body);
        return body;
      }
      if (method === 'DELETE') { thread.values.delete(key); return null; }
    }
    if ((m = /^\/a2a\/tasks\/([^/]+)\/children$/.exec(path)) && method === 'POST') {
      const parent = threadFor(decodeURIComponent(m[1]), project);
      if (!body.as) throw new Refused(400, 'invalid', 'as is required');
      // As T1's Core: a child thread has no work item, so its status and
      // baseline are null, and it copies nothing from its parent.
      const child = addThread(crypto.randomUUID(), parent.project, {
        parentId: parent.id, as: body.as, arguments: body.arguments ?? null, status: null, baseline: null, createdAt: now(),
      });
      parent.children.push(child);
      return { id: child.id, parentId: parent.id, as: child.as, project: child.project, arguments: child.arguments, createdAt: child.createdAt };
    }
    if (path === '/projects/checkout-lock') {
      const lock = checkout.get(project);
      if (method === 'POST') {
        threadFor(body.threadId, project);
        if (lock) throw new Refused(409, 'checkout-locked', 'held', { held: false, threadId: lock.threadId, holder: lock.holder });
        const taken = { lockId: crypto.randomUUID(), threadId: body.threadId, holder: body.holder ?? null, acquiredAt: now() };
        checkout.set(project, taken);
        return { held: true, project, ...taken };
      }
      if (method === 'DELETE') {
        if (!lock) throw new Refused(404, 'not-locked', 'not locked');
        if (lock.lockId !== body.lockId) throw new Refused(409, 'not-holder', 'another lock id', { held: false, threadId: lock.threadId });
        checkout.delete(project);
        return { project, released: true };
      }
    }
    throw new Refused(404, 'no-route', `${method} ${path}`);
  }

  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', chunk => { raw += chunk; });
    req.on('end', async () => {
      const path = req.url.split('?')[0];
      const auth = /^Bearer (.+)$/.exec(req.headers.authorization || '');
      const project = auth && tokens.get(auth[1]);
      let status = 200;
      let answer;
      try {
        if (!project) throw new Refused(401, 'unauthenticated', 'a per-project token is required');
        // Core's views answer 201 to every POST that creates (a step, a lease, a
        // child thread, the checkout lock).
        answer = route(req.method, path, project, raw ? JSON.parse(raw) : (/\/values\//.test(path) ? null : {}));
        if (req.method === 'POST') status = 201;
      } catch (err) {
        if (!(err instanceof Refused)) throw err;
        status = err.status;
        answer = { error: err.code, message: err.message, ...err.detail };
      }
      events.push({ at: Date.now(), method: req.method, path, project, status });
      if (req.method !== 'GET' && hooks.afterWrite) await hooks.afterWrite({ method: req.method, path, status, answer });
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(answer));
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));

  return {
    url: `http://127.0.0.1:${server.address().port}`,
    addProject,
    addThread,
    thread: id => threads.get(id),
    setStatus(id, status, baseline = status) {
      Object.assign(threads.get(id), { status, baseline });
    },
    events,
    hooks,
    close: () => new Promise(resolve => { server.closeAllConnections?.(); server.close(resolve); }),
  };
}
