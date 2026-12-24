import { screen, within } from '@testing-library/react';
import { mockApi, renderApp } from '../testing/mockApi';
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
const st = (status: string | null): DocumentStatus => ({ id: '', documentType: 'PRD', status, statusHistory: [], contentHint: null });

async function overview() {
  mockApi({
    username: 'alice',
    workItems: ITEMS,
    files: {
      'git/library/strategy/a.md': { bytes: new TextEncoder().encode('a'), id: 'd1', status: st('WIP') },
      'git/library/strategy/b.md': { bytes: new TextEncoder().encode('b'), id: 'd2', status: st(null) },
      'git/library/strategy/c.md': 'unregistered',
    },
  });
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
  mockApi({ username: 'alice', workItems: ITEMS });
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
