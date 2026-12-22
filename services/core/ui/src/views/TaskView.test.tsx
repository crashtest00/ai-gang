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
