import type { Decision } from '../../platform/decisions';
import type { WorkItemComment, WorkItemDetail } from '../../platform/workItems';
import type { MockApi } from '../../testing/mockApi';

/**
 * A stand-in for Core's decision routes as Decision Card REQ-01, REQ-02, REQ-06, REQ-13 and REQ-14 state them: the list
 * and its three parameters, the one read with its number, and the answer write, by option or in the person's own words,
 * with its refusals. It also serves each decision's work item read, whose
 * `decision` and `commentable` follow Work Item Modal REQ-03 and REQ-05. The card and its calls run for real; only Core is replaced.
 */
export const MENU = [
  '### Decision 1: Which database?',
  '**Background:** The service stores orders.',
  '**Premises:** One host — `constraint`',
  '',
  '| # | What happens | Example | Cost |',
  '|---|---|---|---|',
  '| 1 | Keep SQLite | one file | no replicas |',
  '| 2 | Move to Postgres | one server | a migration |',
  '| 3 | Drop the store | none | rework |',
  '| 4 | Need more info | — | — |',
  '',
  '**My pick:** 2. It fits the budget.',
  '**Where this comes from:** `notes.md:4` — the load figures',
].join('\n');

const KEY = '11111111-2222-4333-8444-555555555555';
const NOW = '2026-12-24T10:00:00Z';
const CLOSED = ['done', 'cancelled', 'failed'];

export const comment = (id: string, author: string, body: string, created_at = '2026-12-20T09:30:00Z'): WorkItemComment => ({
  id,
  work_item_id: 'd',
  author,
  body,
  reference_file: null,
  reference_function: null,
  source_message_id: null,
  relayed_by: null,
  created_at,
});

/** Core's one series of decision numbers (REQ-13); each decision made here takes the next one. */
let numbered = 0;

/** An open decision put to alice; `patch` changes any field. */
export const decision = (id: string, patch: Partial<Decision> = {}): Decision => ({
  id,
  decisionNumber: ++numbered,
  project: 'alpha',
  type: 'task',
  display_name: `Question ${id}`,
  status: 'ready',
  assignee_user: 'alice',
  assignee_agent_id: null,
  priority: 0,
  description: `Question key: ${KEY}\n${MENU}`,
  created_at: '2026-12-20T09:00:00Z',
  comments: [],
  outcome: 'open',
  answer: null,
  recordTask: { id: `${id}-task`, status: 'proposed', statusSince: '2026-12-20T09:00:00Z' },
  record: null,
  rePresentedBy: null,
  ...patch,
});

/** A decision with an answer whose record task is at `status`. */
export const answered = (id: string, body: string, status = 'ready', patch: Partial<Decision> = {}): Decision =>
  decision(id, {
    outcome: 'answer-taken',
    answer: { body, author: 'alice', createdAt: '2026-12-21T09:30:00Z', relayedBy: null },
    comments: [comment(`${id}-c`, 'alice', body, '2026-12-21T09:30:00Z')],
    recordTask: { id: `${id}-task`, status, statusSince: new Date(Date.now() - 3 * 3_600_000).toISOString() },
    ...patch,
  });

const json = (status: number, body: unknown) => ({ status, body });
const refuse = (status: number, error: string, message: string) => json(status, { error, message });

export function mockDecisions(api: MockApi, seed: Decision[], options: { closedStatuses?: string[] } = {}) {
  const decisions = new Map(seed.map((d) => [d.id, d]));
  const isClosed = (d: Decision) => [...CLOSED, ...(options.closedStatuses ?? [])].includes(d.status);
  /** The body of each answer request, in order. */
  const answers: { id: string; body: unknown }[] = [];

  /** Answers that a test puts ahead of these; the mocked API asks its overrides in the order they were added. */
  type Override = Parameters<MockApi['on']>[0];
  const ahead: Override[] = [];
  api.on(async (req) => {
    for (const o of ahead) {
      const a = await o(req);
      if (a !== undefined) return a;
    }
    const url = new URL(req.path, 'http://x');
    if (url.pathname === '/api/decisions' && req.method === 'GET') {
      const q = url.searchParams;
      const rows = [...decisions.values()]
        .filter((d) => (q.get('project') ?? d.project) === d.project && (q.get('assignee') !== 'me' || d.assignee_user === api.username) && (q.get('state') === 'all' || !isClosed(d)))
        .sort((a, b) => a.created_at.localeCompare(b.created_at));
      return json(200, rows);
    }
    const workItem = /^\/api\/work-items\/([^/]+)$/.exec(url.pathname);
    if (workItem !== null) {
      const d = decisions.get(workItem[1]);
      if (d === undefined) return undefined;
      const closed = isClosed(d);
      const { id, project, type, display_name, status, assignee_user, assignee_agent_id, priority, description, comments } = d;
      const fields = { id, project, type, display_name, status, assignee_user, assignee_agent_id, priority, description, comments };
      return json(200, { ...fields, decision: closed ? 'closed' : 'open', commentable: closed && d.recordTask.status !== 'proposed' } satisfies WorkItemDetail);
    }
    const added = /^\/api\/work-items\/([^/]+)\/comments$/.exec(url.pathname);
    if (added !== null && decisions.has(added[1])) {
      const d = decisions.get(added[1])!;
      const c = comment(`c${d.comments.length + 1}`, api.username, (JSON.parse(String(req.body)) as { body: string }).body, NOW);
      decisions.set(d.id, { ...d, comments: [...d.comments, c] });
      return json(201, c);
    }
    const one = /^\/api\/decisions\/([^/]+)(\/answer)?$/.exec(url.pathname);
    if (one === null) return undefined;
    const d = decisions.get(one[1]);
    if (d === undefined) return refuse(404, 'NOT_A_DECISION', 'There is no decision with this id.');
    if (one[2] === undefined) return json(200, d);
    const body = JSON.parse(String(req.body)) as { option?: unknown; reason?: unknown; own?: unknown };
    answers.push({ id: d.id, body });
    if (req.headers.get('X-CSRFToken') === null) return json(403, { error: 'CSRF' });
    // Exactly one of option and own; own is text that is not blank and not Need more info, and takes no reason (REQ-14).
    const own = 'own' in body;
    if (own === 'option' in body || (own && 'reason' in body)) return refuse(400, 'BAD_ANSWER', 'Send exactly one of option and own, and no reason with own.');
    if (own && (typeof body.own !== 'string' || body.own.trim() === '')) return refuse(400, 'BAD_ANSWER', 'An own answer is text that is not blank.');
    if (own && (body.own as string).trim().replace(/\s+/g, ' ').toLowerCase() === 'need more info') return refuse(400, 'BAD_ANSWER', 'Choose the Need more info option instead.');
    // Core's order: the person, then the record task, then whether the decision is closed.
    if (d.assignee_user !== api.username) return refuse(403, 'NOT_THE_ASSIGNEE', `Only ${d.assignee_user} can answer this decision.`);
    if (d.recordTask.status !== 'proposed') return refuse(409, 'ALREADY_ANSWERED', 'An answer to this decision was already taken.');
    if (isClosed(d)) return refuse(404, 'DECISION_CLOSED', 'This decision is closed, so it takes no answer.');
    const text = own ? `Own answer: ${(body.own as string).trim()}` : body.reason === undefined ? String(body.option) : `${body.option}. ${String(body.reason).trim()}`;
    const next: Decision = {
      ...d,
      outcome: 'answer-taken',
      answer: { body: text, author: api.username, createdAt: NOW, relayedBy: null },
      comments: [...d.comments, comment(`c${d.comments.length + 1}`, api.username, text, NOW)],
      recordTask: { ...d.recordTask, status: 'ready', statusSince: new Date().toISOString() },
    };
    decisions.set(d.id, next);
    return json(200, next);
  });

  return {
    answers,
    first: (o: Override) => void ahead.push(o),
    /** Changes a decision behind the page's back, as another session or tab does. */
    change: (id: string, patch: Partial<Decision>) => void decisions.set(id, { ...decisions.get(id)!, ...patch }),
  };
}
