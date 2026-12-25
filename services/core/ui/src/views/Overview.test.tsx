import { screen, waitFor, within } from '@testing-library/react';
import { mockApi, renderApp, type MockApi } from '../testing/mockApi';
import { parseHash } from '../route';
import type { WorkItem } from '../platform/workItems';
import type { DocumentStatus } from '../platform/library';

const w = (id: string, project: string, status: string, assignee_user: string | null): WorkItem => ({
  id,
  project,
  status,
  assignee_user,
  assignee_agent_id: assignee_user === null ? 'agent-7' : null,
  type: 'task',
  display_name: `Item ${id}`,
  priority: 1,
});
const ITEMS = [w('1', 'alpha', 'ready', 'alice'), w('2', 'alpha', 'ready', 'bob'), w('3', 'alpha', 'done', 'alice'), w('4', 'alpha', 'blocked', 'alice'), w('5', 'beta', 'in-review', null)];
/** Answers each project's activity read with its rows (D2's contract), or with `refusals`' answer for that project. */
function stubActivity(api: MockApi, rows: Record<string, unknown[]> = {}, refusals: Record<string, { status: number; body: unknown }> = {}) {
  api.on((req) => {
    const m = /^\/api\/projects\/([^/]+)\/activity$/.exec(req.path);
    if (m === null || req.method !== 'GET') return undefined;
    const project = decodeURIComponent(m[1]);
    return refusals[project] ?? { status: 200, body: { activity: rows[project] ?? [] } };
  });
}
const st = (status: string | null): DocumentStatus => ({ id: '', documentType: 'PRD', status, statusHistory: [], contentHint: null });

async function overview() {
  const api = mockApi({
    username: 'alice',
    workItems: ITEMS,
    files: {
      'git/library/strategy/a.md': { bytes: new TextEncoder().encode('a'), id: 'd1', status: st('WIP') },
      'git/library/strategy/b.md': { bytes: new TextEncoder().encode('b'), id: 'd2', status: st(null) },
      'git/library/strategy/c.md': 'unregistered',
    },
  });
  stubActivity(api);
  renderApp('#/overview');
  return screen.findByRole('article', { name: 'Project alpha' });
}

const countOf = (scope: HTMLElement, status: string) => within(scope).getByText(status, { selector: 'span' }).parentElement!.querySelector('[data-count]')!.textContent;

test('each project shows its items per status: the ten first with zeros, then others', async () => {
  const alpha = await overview();
  const list = within(alpha).getByRole('list', { name: 'alpha by status' });
  const statuses = within(list).getAllByRole('listitem').map((li) => li.querySelector('span')!.textContent);
  expect(statuses).toEqual(['proposed', 'ready', 'waiting-on-dependency', 'assigned', 'in-progress', 'needs-clarification', 'in-review', 'done', 'cancelled', 'failed', 'blocked']);
  expect(countOf(list, 'ready')).toBe('2');
  expect(countOf(list, 'done')).toBe('1');
  expect(countOf(list, 'proposed')).toBe('0');
  expect(countOf(list, 'blocked')).toBe('1');
  expect(screen.getByRole('article', { name: 'Project beta' })).toBeInTheDocument();
});

test('a status count opens the task view on that project and status', async () => {
  const alpha = await overview();
  const link = within(alpha).getByText('ready', { selector: 'span' }).closest('a')!;
  expect(parseHash(link.getAttribute('href')!)).toEqual({ view: 'tasks', project: 'alpha', type: undefined, mine: false, status: ['ready'] });
});

test('the assigned count counts open items of the person and opens the board without closed statuses', async () => {
  const alpha = await overview();
  const link = within(alpha).getByRole('link', { name: /Assigned to me, open/ });
  expect(link.querySelector('[data-count]')).toHaveTextContent('2');
  const route = parseHash(link.getAttribute('href')!);
  expect(route).toMatchObject({ view: 'tasks', project: 'alpha', mine: true });
  const shown = (route as { status: string[] }).status;
  expect(shown).toContain('ready');
  expect(shown).toContain('blocked');
  for (const closed of ['done', 'cancelled', 'failed']) expect(shown).not.toContain(closed);
});

test("each repository shows its registered documents per ladder status, zeros included, then no status", async () => {
  await overview();
  const repo = await screen.findByRole('article', { name: 'Repository library' });
  const list = within(repo).getByRole('list', { name: 'library by status' });
  const rows = within(list).getAllByRole('listitem').map((li) => [li.querySelector('span')!.textContent, li.querySelector('[data-count]')!.textContent]);
  expect(rows).toEqual([
    ['Draft', '0'],
    ['WIP', '1'],
    ['Ready for Audit', '0'],
    ['Audited', '0'],
    ['In Progress', '0'],
    ['Delivered', '0'],
    ['No status', '1'],
  ]);
});

/** The cards the task view shows once its board has loaded, by name. */
async function boardCards() {
  const board = await screen.findByRole('list', { name: 'Board' });
  return within(board).queryAllByRole('link').map((a) => a.getAttribute('aria-label')).sort();
}

/** Opens the overview, then clicks a count's link as a person does. */
async function clickCount(project: string, link: (scope: HTMLElement) => HTMLElement) {
  stubActivity(mockApi({ username: 'alice', workItems: ITEMS }));
  const user = renderApp('#/overview');
  const scope = await screen.findByRole('article', { name: `Project ${project}` });
  await user.click(link(scope));
  await screen.findByRole('heading', { name: 'Tasks' });
}

test.each([
  ['alpha', 'ready', ['Item 1', 'Item 2']],
  ['alpha', 'done', ['Item 3']],
  ['alpha', 'blocked', ['Item 4']],
  ['alpha', 'proposed', []],
  ['beta', 'in-review', ['Item 5']],
])('clicking the %s "%s" count opens the task view showing exactly those items', async (project, status, expected) => {
  await clickCount(project, (scope) => within(scope).getByText(status, { selector: 'span' }).closest('a')!);
  expect(await boardCards()).toEqual(expected);
});

test('clicking the assigned count opens the task view showing exactly the person\'s open items of that project', async () => {
  // alice's alpha items are 1 (ready), 3 (done, closed) and 4 (blocked); 2 is bob's, 5 is beta's.
  await clickCount('alpha', (scope) => within(scope).getByRole('link', { name: /Assigned to me, open/ }));
  expect(await boardCards()).toEqual(['Item 1', 'Item 4']);
});

// Delivery Monitoring REQ-08, the operator's display: each project's latest activity, with D2's answer as the fixture.

const row = (id: string, detail: unknown, kind = 'delivery-unattributed', occurredAt = '2026-12-25T10:00:00Z') => ({ id, kind, occurredAt, detail });
const failure = row('r1', { reference: 'https://git.example/pull/12', branch: 'feature/x', event: 'failure', build_url: 'https://ci.example/job/12', failed_stage: 'Test' });
const deployment = row('r2', { reference: 'https://git.example/pull/13', branch: 'feature/y', event: 'deployment', build_url: 'https://ci.example/job/13', failed_stage: null });

/** Opens the overview with each project's activity answered as given; resolves the project's card once its rows have settled. */
async function activityOf(rows: Record<string, unknown[]>, refusals: Record<string, { status: number; body: unknown }> = {}) {
  const api = mockApi({ username: 'alice', workItems: ITEMS });
  stubActivity(api, rows, refusals);
  renderApp('#/overview');
  const card = async (project: string) => {
    const scope = await screen.findByRole('article', { name: `Project ${project}` });
    await waitFor(() => expect(within(scope).queryByText('Loading…')).not.toBeInTheDocument());
    return scope;
  };
  return { api, card };
}

const entries = (scope: HTMLElement) => within(within(scope).getByRole('list', { name: /latest activity/ })).getAllByRole('listitem');

test('a build failure and a deployment no work item claims are said in words, with the reference, the branch, the time and the build', async () => {
  const { card } = await activityOf({ alpha: [failure, deployment] });
  const alpha = await card('alpha');
  expect(within(alpha).getByRole('heading', { name: 'Latest activity', level: 4 })).toBeInTheDocument();
  const [f, d] = entries(alpha);
  expect(f).toHaveTextContent('A build failed at the stage Test, and no work item claims it.');
  expect(f).toHaveTextContent('Branch: feature/x');
  expect(within(f).getByRole('link', { name: 'https://git.example/pull/12' })).toHaveAttribute('href', 'https://git.example/pull/12');
  expect(within(f).getByRole('link', { name: 'Open the build' })).toHaveAttribute('href', 'https://ci.example/job/12');
  expect(f.querySelector('time')).toHaveAttribute('dateTime', '2026-12-25T10:00:00Z');
  expect(d).toHaveTextContent('A deployment was made, and no work item claims it.');
  expect(d).toHaveTextContent('Branch: feature/y');
  expect(within(d).getByRole('link', { name: 'Open the build' })).toHaveAttribute('href', 'https://ci.example/job/13');
});

test('a late push no work item claims is said in words, with the reference and the branch, and no build', async () => {
  const { card } = await activityOf({
    alpha: [row('l1', { reference: 'https://git.example/pull/16', branch: 'feature/z', event: 'late-push', head_commit: '0123456789abcdef0123456789abcdef01234567', build_url: null, failed_stage: null })],
  });
  const [l] = entries(await card('alpha'));
  expect(l).toHaveTextContent('A commit was pushed after its pull request merged, and no work item claims it.');
  expect(l).toHaveTextContent('Branch: feature/z');
  expect(within(l).getByRole('link', { name: 'https://git.example/pull/16' })).toHaveAttribute('href', 'https://git.example/pull/16');
  expect(l).not.toHaveTextContent('build');
  expect(l).not.toHaveTextContent('stage');
});

test('a null branch and a null stage leave them out, and a null or partial detail does not break the view', async () => {
  const { card } = await activityOf({
    alpha: [
      row('n1', { reference: 'https://git.example/pull/14', branch: null, event: 'failure', build_url: 'https://ci.example/job/14', failed_stage: null }),
      row('n2', null),
      row('n3', { event: 'deployment' }),
    ],
  });
  const [n1, n2, n3] = entries(await card('alpha'));
  expect(n1).toHaveTextContent('A build failed, and no work item claims it.');
  expect(n1).not.toHaveTextContent('stage');
  expect(n1).not.toHaveTextContent('Branch');
  expect(n2).toHaveTextContent('no work item claims it');
  expect(n2).toHaveTextContent('Reference: unknown');
  expect(within(n2).queryByRole('link')).not.toBeInTheDocument();
  expect(n3).toHaveTextContent('A deployment was made, and no work item claims it.');
});

test('a kind the view does not know shows its name and time, and nothing of its detail', async () => {
  const { card } = await activityOf({ alpha: [row('k1', { reference: 'https://git.example/pull/15', note: 'secret words' }, 'dispatch-paused')] });
  const [k] = entries(await card('alpha'));
  expect(k).toHaveTextContent('dispatch-paused');
  expect(k.querySelector('time')).toHaveAttribute('dateTime', '2026-12-25T10:00:00Z');
  expect(k).not.toHaveTextContent('secret words');
  expect(k).not.toHaveTextContent('pull/15');
  expect(within(k).queryByRole('link')).not.toBeInTheDocument();
});

test('a project with no rows says so', async () => {
  const { card } = await activityOf({ alpha: [] });
  const alpha = await card('alpha');
  expect(within(alpha).getByText('No recent activity.')).toBeInTheDocument();
  expect(within(alpha).queryByRole('alert')).not.toBeInTheDocument();
});

test("a failed read shows Core's words in that card only, never as no activity, and keeps the counts and the other project's rows", async () => {
  const { card } = await activityOf({ beta: [deployment] }, { alpha: { status: 500, body: { error: 'activity table unreadable' } } });
  const alpha = await card('alpha');
  expect(within(alpha).getByRole('alert')).toHaveTextContent('activity table unreadable');
  expect(within(alpha).queryByText('No recent activity.')).not.toBeInTheDocument();
  expect(countOf(within(alpha).getByRole('list', { name: 'alpha by status' }), 'ready')).toBe('2');
  const beta = await card('beta');
  expect(within(beta).queryByRole('alert')).not.toBeInTheDocument();
  expect(entries(beta)[0]).toHaveTextContent('A deployment was made');
});

test('of more than five rows the first five are shown, in the order the server gave', async () => {
  const rows = Array.from({ length: 7 }, (_, i) => row(`m${i}`, {}, `kind-${i}`));
  const { card } = await activityOf({ alpha: rows });
  expect(entries(await card('alpha')).map((li) => li.querySelector('span')!.textContent)).toEqual(['kind-0', 'kind-1', 'kind-2', 'kind-3', 'kind-4']);
});

test('an address that is not http or https is shown as text, never as a link', async () => {
  const { card } = await activityOf({
    alpha: [row('x1', { reference: 'javascript:alert(1)', branch: '<b>x</b>', event: 'failure', build_url: 'ftp://ci.example/12', failed_stage: '<i>Test</i>' })],
  });
  const [x] = entries(await card('alpha'));
  expect(within(x).queryByRole('link')).not.toBeInTheDocument();
  expect(x).toHaveTextContent('Reference: javascript:alert(1)');
  expect(x).toHaveTextContent('Build: ftp://ci.example/12');
  expect(x).toHaveTextContent('Branch: <b>x</b>');
  expect(x).toHaveTextContent('A build failed at the stage <i>Test</i>');
  expect(x.querySelector('b, i')).toBeNull();
});

test("each project's activity is read once, by its encoded name", async () => {
  const { api, card } = await activityOf({});
  await card('alpha');
  await card('beta');
  const reads = api.requests.filter((r) => r.path.includes('/activity')).map((r) => r.path).sort();
  expect(reads).toEqual(['/api/projects/alpha/activity', '/api/projects/beta/activity']);
});
