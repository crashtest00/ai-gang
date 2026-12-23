import { screen, within } from '@testing-library/react';
import { mockApi, renderApp } from '../testing/mockApi';
import type { WorkItem } from '../platform/workItems';

const ITEMS: WorkItem[] = [
  { id: 'a1', project: 'alpha', type: 'story', display_name: 'Alpha story', status: 'ready', assignee_user: 'alice', assignee_agent_id: null, priority: 3 },
  { id: 'a2', project: 'alpha', type: 'task', display_name: 'Alpha task', status: 'in-progress', assignee_user: null, assignee_agent_id: 'agent-9', priority: 0 },
  { id: 'a3', project: 'alpha', type: 'task', display_name: 'Alpha loose', status: 'parked', assignee_user: null, assignee_agent_id: null, priority: 1 },
  { id: 'b1', project: 'beta', type: 'bug', display_name: 'Beta bug', status: 'done', assignee_user: 'bob', assignee_agent_id: null, priority: 2 },
];

const board = () => screen.getByRole('list', { name: 'Board' });
const columns = () => within(board()).getAllByRole('listitem').filter((el) => el.tagName === 'SECTION').map((el) => el.getAttribute('aria-label')!.replace('Column ', ''));
const cards = () => within(board()).queryAllByRole('link').map((a) => a.getAttribute('aria-label'));

async function open(hash = '#/tasks') {
  const api = mockApi({ username: 'alice', workItems: ITEMS });
  const user = renderApp(hash);
  await screen.findByRole('link', { name: hash.includes('beta') ? 'Beta bug' : 'Alpha story' });
  return { api, user };
}

test('defaults: the first project, all types, not only mine, every column; the ten always, others when present', async () => {
  await open();
  expect(screen.getByRole('combobox', { name: 'Project' })).toHaveValue('alpha');
  expect(screen.getByRole('combobox', { name: 'Type' })).toHaveValue('');
  expect(screen.getByRole('checkbox', { name: 'Assigned to me' })).not.toBeChecked();
  expect(columns()).toEqual(['proposed', 'ready', 'waiting-on-dependency', 'assigned', 'in-progress', 'needs-clarification', 'in-review', 'done', 'cancelled', 'failed', 'parked']);
  expect(cards().sort()).toEqual(['Alpha loose', 'Alpha story', 'Alpha task']);
});

test("a card shows its name, type, assignee and priority, and opens the item's admin page", async () => {
  await open();
  const story = screen.getByRole('link', { name: 'Alpha story' });
  expect(story).toHaveAttribute('href', '/django-admin/workitems/workitem/a1/change/');
  expect(story.querySelector('[data-field="type"]')).toHaveTextContent('story');
  expect(story.querySelector('[data-field="assignee"]')).toHaveTextContent('alice');
  expect(story.querySelector('[data-field="priority"]')).toHaveTextContent('3');
  const task = screen.getByRole('link', { name: 'Alpha task' });
  expect(task.querySelector('[data-field="assignee"]')).toHaveTextContent('agent-9');
  expect(task.querySelector('[data-field="priority"]')).toHaveTextContent('none');
  expect(screen.getByRole('link', { name: 'Alpha loose' }).querySelector('[data-field="assignee"]')).toHaveTextContent('unassigned');
  expect(within(screen.getByRole('listitem', { name: 'Column ready' })).getByRole('link', { name: 'Alpha story' })).toBeInTheDocument();
});

test('the board is read-only: it offers no button to change an item', async () => {
  await open();
  expect(within(board()).queryAllByRole('button')).toHaveLength(0);
  expect(within(board()).queryAllByRole('textbox')).toHaveLength(0);
});

test('the project list comes from an unfiltered read, the types from the project read, the board from the filters', async () => {
  const { api, user } = await open();
  await user.selectOptions(screen.getByRole('combobox', { name: 'Type' }), 'task');
  await screen.findByRole('link', { name: 'Alpha task' });
  expect(screen.queryByRole('link', { name: 'Alpha story' })).toBeNull();
  expect(window.location.hash).toBe('#/tasks?project=alpha&type=task');
  // The type list still holds every type of the project.
  expect(within(screen.getByRole('combobox', { name: 'Type' })).getAllByRole('option').map((o) => o.textContent)).toEqual(['All', 'story', 'task']);
  const paths = api.requests.map((r) => r.path);
  expect(paths).toContain('/api/work-items');
  expect(paths).toContain('/api/work-items?project=alpha');
  expect(paths).toContain('/api/work-items?project=alpha&type=task');
});

test('"Assigned to me" reads only the person\'s items', async () => {
  const { api, user } = await open();
  await user.click(screen.getByRole('checkbox', { name: 'Assigned to me' }));
  await vi.waitFor(() => expect(cards()).toEqual(['Alpha story']));
  expect(api.requests.map((r) => r.path)).toContain('/api/work-items?project=alpha&assignee=me');
  expect(window.location.hash).toBe('#/tasks?project=alpha&mine=1');
});

test('the status filter hides columns without a new read', async () => {
  const { api, user } = await open();
  const before = api.requests.length;
  await user.click(within(screen.getByRole('group', { name: 'Status' })).getByRole('checkbox', { name: 'ready' }));
  expect(columns()).not.toContain('ready');
  expect(columns()).toContain('in-progress');
  expect(api.requests.length).toBe(before);
  expect(window.location.hash).toContain('status=');
  expect(window.location.hash).not.toContain('status=ready');
});

test('changing the project shows that project and resets the type', async () => {
  const { user } = await open('#/tasks?project=alpha&type=story');
  await user.selectOptions(screen.getByRole('combobox', { name: 'Project' }), 'beta');
  expect(await screen.findByRole('link', { name: 'Beta bug' })).toBeInTheDocument();
  expect(window.location.hash).toBe('#/tasks?project=beta');
});

// Every combination of the four filters (REQ-07): each case opens the board from its fragment and must show
// exactly the items the filters select, computed here independently of the view.
const MIXED: WorkItem[] = [
  ['m1', 'alpha', 'story', 'ready', 'alice'],
  ['m2', 'alpha', 'story', 'ready', 'bob'],
  ['m3', 'alpha', 'task', 'ready', 'alice'],
  ['m4', 'alpha', 'story', 'in-progress', 'alice'],
  ['m5', 'alpha', 'task', 'in-progress', null],
  ['m6', 'alpha', 'story', 'done', 'alice'],
  ['m7', 'beta', 'story', 'ready', 'alice'],
  ['m8', 'beta', 'bug', 'ready', 'alice'],
].map(([id, project, type, status, user]) => ({
  id: id!,
  project: project!,
  type: type!,
  status: status!,
  display_name: `Card ${id}`,
  assignee_user: user,
  assignee_agent_id: null,
  priority: 1,
}));

const combinations = ['alpha', 'beta'].flatMap((project) =>
  [undefined, 'story'].flatMap((type) =>
    [false, true].flatMap((mine) => [undefined, ['ready'], ['ready', 'in-progress']].map((status) => ({ project, type, mine, status }))),
  ),
);

test.each(combinations)('filters %o show exactly the matching items', async ({ project, type, mine, status }) => {
  mockApi({ username: 'alice', workItems: MIXED });
  const params = new URLSearchParams({ project });
  if (type !== undefined) params.set('type', type);
  if (mine) params.set('mine', '1');
  for (const s of status ?? []) params.append('status', s);
  renderApp(`#/tasks?${params}`);
  const expected = MIXED.filter(
    (i) => i.project === project && (type === undefined || i.type === type) && (!mine || i.assignee_user === 'alice') && (status === undefined || status.includes(i.status)),
  )
    .map((i) => i.display_name)
    .sort();
  await screen.findByRole('list', { name: 'Board' });
  expect(cards().sort()).toEqual(expected);
  if (status !== undefined) expect(columns()).toEqual(status);
});

test('setting all the filters through the controls narrows the board to exactly the matching items', async () => {
  mockApi({ username: 'alice', workItems: MIXED });
  const user = renderApp('#/tasks');
  await screen.findByRole('link', { name: 'Card m1' });
  await user.selectOptions(screen.getByRole('combobox', { name: 'Type' }), 'story');
  await vi.waitFor(() => expect(cards().sort()).toEqual(['Card m1', 'Card m2', 'Card m4', 'Card m6']));
  await user.click(screen.getByRole('checkbox', { name: 'Assigned to me' }));
  await vi.waitFor(() => expect(cards().sort()).toEqual(['Card m1', 'Card m4', 'Card m6']));
  await user.click(within(screen.getByRole('group', { name: 'Status' })).getByRole('checkbox', { name: 'done' }));
  expect(cards().sort()).toEqual(['Card m1', 'Card m4']);
  expect(window.location.hash).toMatch(/^#\/tasks\?project=alpha&type=story&mine=1&status=/);
  // Changing the type keeps "assigned to me" and the status filter.
  await user.selectOptions(screen.getByRole('combobox', { name: 'Type' }), 'task');
  await vi.waitFor(() => expect(cards().sort()).toEqual(['Card m3']));
  expect(columns()).not.toContain('done');
});
