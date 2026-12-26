import { cleanup, fireEvent, screen, within } from '@testing-library/react';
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

test("a card shows its name, type, assignee and priority, and opens the item's modal", async () => {
  await open();
  const story = screen.getByRole('link', { name: 'Alpha story' });
  expect(story).toHaveAttribute('href', '#/tasks?item=a1');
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

// The PRD and Feature filters (Work Item Modal REQ-07).
const doc = (id: string, name: string) => ({ id, name });
const PRD1 = doc('prd1', 'p1/PRD.md');
const PRD2 = doc('prd2', 'p2/PRD.md');
const FEAT_A = doc('fa', 'p1/a.md');
const FEAT_B = doc('fb', 'p2/b.md');
const FEAT_C = doc('fc', 'p1/c.md');
const governed = (id: string, type: string, feature: WorkItem['feature'], prd: WorkItem['prd']): WorkItem => ({
  id,
  project: 'alpha',
  type,
  status: 'ready',
  display_name: `Gov ${id}`,
  assignee_user: null,
  assignee_agent_id: null,
  priority: 1,
  feature,
  prd,
});
const GOVERNED: WorkItem[] = [
  governed('sA', 'story', FEAT_A, PRD1),
  governed('tA', 'task', FEAT_A, PRD1),
  governed('sB', 'story', FEAT_B, PRD2),
  governed('tB', 'task', FEAT_B, PRD2),
  governed('sU', 'story', null, null),
  governed('tU', 'task', null, null),
  governed('sP', 'story', null, PRD1),
  governed('bC', 'bug', FEAT_C, null),
];
type User = ReturnType<typeof renderApp>;
const optionsOf = (name: string) => within(screen.getByRole('combobox', { name })).getAllByRole('option').map((o) => o.textContent);
const names = () => cards().sort();

async function openGoverned(hash: string, items = GOVERNED) {
  const api = mockApi({ username: 'alice', workItems: items });
  const user = renderApp(hash);
  await screen.findByRole('list', { name: 'Board' });
  await vi.waitFor(() => expect(cards().length).toBeGreaterThan(0));
  return { api, user };
}

test('Feature offers each feature of the loaded items and "No feature"; choosing one shows its items and makes no read', async () => {
  const { api, user } = await openGoverned('#/tasks?project=alpha&type=story');
  expect(optionsOf('PRD')).toEqual(['All', 'p1/PRD.md', 'p2/PRD.md', 'No PRD']);
  expect(optionsOf('Feature')).toEqual(['All', 'p1/a.md', 'p2/b.md', 'No feature']);
  const before = api.requests.length;
  await user.selectOptions(screen.getByRole('combobox', { name: 'Feature' }), 'p1/a.md');
  expect(names()).toEqual(['Gov sA']);
  expect(api.requests.length).toBe(before);
  expect(window.location.hash).toBe('#/tasks?project=alpha&type=story&feature=fa');
});

test('a new load that includes a story linked to another specification also offers that feature', async () => {
  const { user } = await openGoverned('#/tasks?project=alpha&type=story');
  expect(optionsOf('Feature')).not.toContain('p1/c.md');
  await user.selectOptions(screen.getByRole('combobox', { name: 'Type' }), '');
  await vi.waitFor(() => expect(optionsOf('Feature')).toContain('p1/c.md'));
});

test('with the type set to task the choices still name the features of the subtasks', async () => {
  await openGoverned('#/tasks?project=alpha&type=task');
  expect(optionsOf('Feature')).toEqual(['All', 'p1/a.md', 'p2/b.md', 'No feature']);
  expect(names()).toEqual(['Gov tA', 'Gov tB', 'Gov tU']);
});

test('choosing a PRD narrows the Feature choices and the board, and keeps a feature that is still a choice', async () => {
  const { user } = await openGoverned('#/tasks?project=alpha');
  await user.selectOptions(screen.getByRole('combobox', { name: 'PRD' }), 'p1/PRD.md');
  expect(optionsOf('Feature')).toEqual(['All', 'p1/a.md', 'No feature']);
  expect(names()).toEqual(['Gov sA', 'Gov sP', 'Gov tA']);
  await user.selectOptions(screen.getByRole('combobox', { name: 'Feature' }), 'p1/a.md');
  expect(names()).toEqual(['Gov sA', 'Gov tA']);
  await user.selectOptions(screen.getByRole('combobox', { name: 'PRD' }), 'All');
  expect(screen.getByRole('combobox', { name: 'Feature' })).toHaveValue('fa');
  expect(window.location.hash).toBe('#/tasks?project=alpha&feature=fa');
});

test('changing the PRD clears a chosen feature that is not a choice under the new PRD', async () => {
  const { user } = await openGoverned('#/tasks?project=alpha&prd=prd1&feature=fa');
  expect(names()).toEqual(['Gov sA', 'Gov tA']);
  await user.selectOptions(screen.getByRole('combobox', { name: 'PRD' }), 'p2/PRD.md');
  expect(screen.getByRole('combobox', { name: 'Feature' })).toHaveValue('');
  expect(names()).toEqual(['Gov sB', 'Gov tB']);
  expect(window.location.hash).toBe('#/tasks?project=alpha&prd=prd2');
});

test('a story linked straight to a PRD shows under that PRD and "No feature"; "No PRD" shows items without one', async () => {
  const { user } = await openGoverned('#/tasks?project=alpha&prd=prd1&feature=none');
  expect(names()).toEqual(['Gov sP']);
  await user.selectOptions(screen.getByRole('combobox', { name: 'PRD' }), 'No PRD');
  expect(optionsOf('Feature')).toEqual(['All', 'p1/c.md', 'No feature']);
  // "No feature" is still a choice under "No PRD", so it stays chosen.
  expect(names()).toEqual(['Gov sU', 'Gov tU']);
  expect(window.location.hash).toBe('#/tasks?project=alpha&prd=none&feature=none');
  await user.selectOptions(screen.getByRole('combobox', { name: 'Feature' }), 'All');
  expect(names()).toEqual(['Gov bC', 'Gov sU', 'Gov tU']);
});

test('two PRDs with the same label show each its id after the label', async () => {
  const twin = (id: string) => doc(id, 'strategy/PRD.md');
  await openGoverned('#/tasks?project=alpha', [governed('x1', 'story', null, twin('t1')), governed('x2', 'story', null, twin('t2')), governed('x3', 'story', null, PRD1)]);
  expect(optionsOf('PRD')).toEqual(['All', 'p1/PRD.md', 'strategy/PRD.md (t1)', 'strategy/PRD.md (t2)']);
});

test('a fragment with both parameters restores both filters; an id no loaded item has shows "All" and stays in the fragment', async () => {
  await openGoverned('#/tasks?project=alpha&prd=prd2&feature=fb');
  expect(screen.getByRole('combobox', { name: 'PRD' })).toHaveValue('prd2');
  expect(screen.getByRole('combobox', { name: 'Feature' })).toHaveValue('fb');
  expect(names()).toEqual(['Gov sB', 'Gov tB']);
  cleanup();
  await openGoverned('#/tasks?project=alpha&prd=gone&feature=lost');
  expect(screen.getByRole('combobox', { name: 'PRD' })).toHaveValue('');
  expect(screen.getByRole('combobox', { name: 'Feature' })).toHaveValue('');
  expect(names()).toHaveLength(GOVERNED.length);
  expect(window.location.hash).toBe('#/tasks?project=alpha&prd=gone&feature=lost');
});

test.each([
  ['the type', (user: User) => user.selectOptions(screen.getByRole('combobox', { name: 'Type' }), 'story'), '&type=story'],
  ['"Assigned to me"', (user: User) => user.click(screen.getByRole('checkbox', { name: 'Assigned to me' })), '&mine=1'],
  ['a status', (user: User) => user.click(screen.getByRole('checkbox', { name: 'parked' })), '&status=proposed&status=ready&status=waiting-on-dependency&status=assigned&status=in-progress&status=needs-clarification&status=in-review&status=done&status=cancelled&status=failed'],
  ['the feature', (user: User) => user.selectOptions(screen.getByRole('combobox', { name: 'Feature' }), 'p1/a.md'), '&feature=fa'],
  ['the PRD', (user: User) => user.selectOptions(screen.getByRole('combobox', { name: 'PRD' }), 'p1/PRD.md'), '&prd=prd1'],
])('changing %s drops from the fragment a PRD and a feature that no loaded item has', async (_name, change, added) => {
  const { user } = await openGoverned('#/tasks?project=alpha&prd=gone&feature=lost', [...GOVERNED, { ...governed('pA', 'story', FEAT_A, PRD1), status: 'parked' }]);
  await change(user);
  expect(window.location.hash).toBe(`#/tasks?project=alpha${added}`);
});

test('changing the type keeps a PRD and a feature that the loaded items have', async () => {
  const { user } = await openGoverned('#/tasks?project=alpha&prd=prd1&feature=fa');
  await user.selectOptions(screen.getByRole('combobox', { name: 'Type' }), 'task');
  expect(window.location.hash).toBe('#/tasks?project=alpha&type=task&prd=prd1&feature=fa');
});

test('a filter change while the board loads keeps a PRD and a feature that are not known yet', async () => {
  const api = mockApi({ username: 'alice', workItems: GOVERNED });
  let release: () => void = () => undefined;
  const held = new Promise<void>((resolve) => (release = resolve));
  api.on(async (req) => {
    if (req.path === '/api/work-items?project=alpha&assignee=me') await held;
    return undefined;
  });
  const user = renderApp('#/tasks?project=alpha&mine=1&prd=prd1&feature=fa');
  await user.click(await screen.findByRole('checkbox', { name: 'Assigned to me' }));
  expect(window.location.hash).toBe('#/tasks?project=alpha&prd=prd1&feature=fa');
  release();
  await vi.waitFor(() => expect(names()).toEqual(['Gov sA', 'Gov tA']));
});

test('the status boxes stay those of the loaded items and each count is the number of cards shown', async () => {
  const items = [...GOVERNED, { ...governed('dA', 'story', FEAT_A, PRD1), status: 'done' }];
  const { user } = await openGoverned('#/tasks?project=alpha', items);
  await user.selectOptions(screen.getByRole('combobox', { name: 'Feature' }), 'p2/b.md');
  expect(within(screen.getByRole('group', { name: 'Status' })).getByRole('checkbox', { name: 'done' })).toBeInTheDocument();
  expect(within(screen.getByRole('listitem', { name: 'Column done' })).queryAllByRole('link')).toHaveLength(0);
  expect(screen.getByRole('listitem', { name: 'Column ready' })).toHaveTextContent('ready2');
});

test('changing the project clears both filters', async () => {
  const other = { ...governed('z1', 'story', null, null), project: 'beta' };
  const { user } = await openGoverned('#/tasks?project=alpha&prd=prd1&feature=fa', [...GOVERNED, other]);
  await user.selectOptions(screen.getByRole('combobox', { name: 'Project' }), 'beta');
  expect(await screen.findByRole('link', { name: 'Gov z1' })).toBeInTheDocument();
  expect(window.location.hash).toBe('#/tasks?project=beta');
});

// BF-094: the "Filters" button beside the title shows and hides the filters.
describe('BF-094: the filters can be hidden', () => {
  const narrowWindow = () =>
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: (media: string) => ({ matches: false, media, onchange: null, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false }),
    });
  afterEach(() => {
    delete (window as { matchMedia?: unknown }).matchMedia;
  });
  const filtersButton = () => screen.getByRole('button', { name: /^Filters/ });
  const note = () => document.querySelector('[data-field="filters-note"]');

  test('in a wide window the filters start shown; hiding them names the project beside the title, makes no read and leaves the address', async () => {
    const { api, user } = await open('#/tasks?project=alpha&type=story');
    expect(filtersButton()).toHaveAttribute('aria-expanded', 'true');
    expect(filtersButton()).toHaveAttribute('aria-controls', screen.getByRole('form', { name: 'Filters' }).id);
    expect(note()).toBeNull();
    const before = api.requests.length;
    await user.click(filtersButton());
    expect(filtersButton()).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('form', { name: 'Filters' })).toBeNull();
    expect(screen.queryByRole('combobox', { name: 'Project' })).toBeNull();
    expect(screen.getByRole('heading', { name: 'Tasks' }).parentElement).toContainElement(note() as HTMLElement);
    expect(note()).toHaveTextContent(/^alpha$/);
    expect(cards()).toEqual(['Alpha story']);
    await user.click(filtersButton());
    expect(screen.getByRole('combobox', { name: 'Type' })).toHaveValue('story');
    expect(note()).toBeNull();
    expect(api.requests.length).toBe(before);
    expect(window.location.hash).toBe('#/tasks?project=alpha&type=story');
  });

  test('in a narrow window the filters start hidden, the board and the project name still shown', async () => {
    narrowWindow();
    const { user } = await open();
    expect(filtersButton()).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('combobox', { name: 'Project' })).toBeNull();
    expect(note()).toHaveTextContent(/^alpha$/);
    expect(cards().sort()).toEqual(['Alpha loose', 'Alpha story', 'Alpha task']);
    await user.click(filtersButton());
    expect(screen.getByRole('combobox', { name: 'Project' })).toHaveValue('alpha');
  });

  test('the button counts Type, PRD, Feature, "Assigned to me" and Status, Status once; never Project', async () => {
    mockApi({ username: 'alice', workItems: ITEMS });
    renderApp('#/tasks?project=beta');
    await screen.findByRole('link', { name: 'Beta bug' });
    expect(filtersButton()).toHaveTextContent(/^Filters$/);
    cleanup();
    mockApi({ username: 'alice', workItems: ITEMS });
    renderApp('#/tasks?project=alpha&type=story&mine=1&status=ready&status=done');
    await screen.findByRole('link', { name: 'Alpha story' });
    expect(filtersButton()).toHaveTextContent(/^Filters \(3\)$/);
  });

  test('a PRD and a feature count when the view uses them, and not when it treats them as "All"', async () => {
    await openGoverned('#/tasks?project=alpha&prd=prd2&feature=fb');
    expect(filtersButton()).toHaveTextContent(/^Filters \(2\)$/);
    cleanup();
    await openGoverned('#/tasks?project=alpha&prd=gone&feature=lost');
    expect(filtersButton()).toHaveTextContent(/^Filters$/);
  });

  test('the count follows a filter changed through the controls', async () => {
    const { user } = await open();
    await user.click(screen.getByRole('checkbox', { name: 'Assigned to me' }));
    await vi.waitFor(() => expect(filtersButton()).toHaveTextContent(/^Filters \(1\)$/));
    await user.click(within(screen.getByRole('group', { name: 'Status' })).getByRole('checkbox', { name: 'ready' }));
    expect(filtersButton()).toHaveTextContent(/^Filters \(2\)$/);
  });
});

// Verdict Check and Rework REQ-09: the Parked filter, its count and the card's mark. The marker is not the custom status `parked`.
describe('REQ-09: the Parked filter', () => {
  const marker = (reason: string) => ({ cause: 'rework-exhausted', reason, parkedAt: '2026-12-24T08:00:00Z', verification: null, pullRequest: null });
  const PARKED_ITEMS: WorkItem[] = [
    { id: 'p1', project: 'alpha', type: 'task', display_name: 'Parked ready', status: 'ready', assignee_user: null, assignee_agent_id: 'agent-9', priority: 0, parked: marker('two rounds') },
    { id: 'p2', project: 'alpha', type: 'story', display_name: 'Parked done', status: 'done', assignee_user: 'alice', assignee_agent_id: null, priority: 0, parked: marker('story check') },
    { id: 'p3', project: 'alpha', type: 'task', display_name: 'Plain task', status: 'ready', assignee_user: null, assignee_agent_id: null, priority: 0, parked: null },
    // The custom status `parked`, with no marker: it is not a parked item.
    { id: 'p4', project: 'alpha', type: 'task', display_name: 'Status only', status: 'parked', assignee_user: null, assignee_agent_id: null, priority: 0 },
    { id: 'q1', project: 'beta', type: 'bug', display_name: 'Beta plain', status: 'ready', assignee_user: null, assignee_agent_id: null, priority: 0 },
  ];
  const parkedBox = () => screen.getByRole('checkbox', { name: /^Parked/ });

  async function openParked(hash: string, first: string, items = PARKED_ITEMS) {
    const api = mockApi({ username: 'alice', workItems: items });
    const user = renderApp(hash);
    await screen.findByRole('link', { name: first });
    return { api, user };
  }

  test("the filter shows the number of the project's parked items, and a card with the marker says Parked in text", async () => {
    await openParked('#/tasks?project=alpha', 'Parked ready');
    await vi.waitFor(() => expect(parkedBox()).toHaveAccessibleName('Parked (2)'));
    expect(parkedBox()).not.toBeChecked();
    const card = screen.getByRole('link', { name: 'Parked ready' });
    expect(within(card).getByText('Parked')).toHaveAttribute('data-field', 'parked');
    expect(within(screen.getByRole('link', { name: 'Plain task' })).queryByText('Parked')).toBeNull();
    expect(within(screen.getByRole('link', { name: 'Status only' })).queryByText('Parked')).toBeNull();
  });

  test('the count is of the chosen project whatever the other filters are', async () => {
    // No loaded item matches these filters, and both parked items still count.
    mockApi({ username: 'alice', workItems: PARKED_ITEMS });
    renderApp('#/tasks?project=alpha&type=bug&mine=1&status=in-progress');
    await vi.waitFor(() => expect(parkedBox()).toHaveAccessibleName('Parked (2)'));
    expect(cards()).toEqual([]);
  });

  test('a project with no parked item shows zero, and so does a Core that gives no parked field', async () => {
    await openParked('#/tasks?project=beta', 'Beta plain');
    await vi.waitFor(() => expect(parkedBox()).toHaveAccessibleName('Parked (0)'));
    cleanup();
    await openParked('#/tasks?project=alpha', 'Status only', [PARKED_ITEMS[3]]);
    await vi.waitFor(() => expect(parkedBox()).toHaveAccessibleName('Parked (0)'));
  });

  test('turning it on writes its own key, not a status, and shows only the parked items, at any status, hidden columns included', async () => {
    const { api, user } = await openParked('#/tasks?project=alpha&status=ready', 'Parked ready');
    // The Status filter hides `done`, where one parked item is.
    expect(cards()).toEqual(['Parked ready', 'Plain task']);
    const reads = api.requests.length;
    await user.click(parkedBox());
    expect(window.location.hash).toBe('#/tasks?project=alpha&parked=1&status=ready');
    expect(cards()).toEqual(['Parked ready', 'Parked done']);
    expect(columns()).toContain('done');
    expect(columns()).toContain('parked');
    expect(within(screen.getByRole('group', { name: 'Status' })).getByRole('checkbox', { name: 'ready' })).toBeDisabled();
    expect(api.requests.slice(reads).filter((r) => r.path.startsWith('/api/work-items'))).toEqual([]);
    await user.click(parkedBox());
    expect(window.location.hash).toBe('#/tasks?project=alpha&status=ready');
    expect(cards()).toEqual(['Parked ready', 'Plain task']);
  });

  test('an address with the filter on opens the same view, and the filter counts on the Filters button', async () => {
    await openParked('#/tasks?project=alpha&parked=1', 'Parked ready');
    expect(parkedBox()).toBeChecked();
    expect(cards()).toEqual(['Parked ready', 'Parked done']);
    expect(screen.getByRole('button', { name: /^Filters/ })).toHaveTextContent(/^Filters \(1\)$/);
  });

  test('the custom status `parked` stays a status: its filter shows the item with that status and no marker', async () => {
    await openParked('#/tasks?project=alpha&status=parked', 'Status only');
    expect(parkedBox()).not.toBeChecked();
    expect(cards()).toEqual(['Status only']);
  });

  test('the other filters still narrow the parked items', async () => {
    await openParked('#/tasks?project=alpha&type=story&parked=1', 'Parked done');
    expect(cards()).toEqual(['Parked done']);
  });
});

// Release REQ-01: a person creates a release in the open project, from the task view.
describe('REQ-01: create a release', () => {
  const newRelease = () => screen.getByRole('button', { name: 'New release' });
  const nameField = () => screen.getByRole('textbox', { name: 'Name' });
  const createButton = () => screen.getByRole('button', { name: 'Create release' });
  const creates = (api: ReturnType<typeof mockApi>) => api.requests.filter((r) => r.method === 'POST' && r.path === '/api/releases');

  test('REQ-01: the request carries the open project and the trimmed name, and no version', async () => {
    const { api, user } = await open();
    await user.click(newRelease());
    expect(nameField()).toHaveFocus();
    expect(screen.queryByText(/version/i)).toBeNull();
    expect(screen.getAllByRole('textbox')).toHaveLength(1);
    await user.type(nameField(), '  Spring  ');
    await user.click(createButton());
    await vi.waitFor(() => expect(creates(api)).toHaveLength(1));
    expect(JSON.parse(String(creates(api)[0].body))).toEqual({ project: 'alpha', name: 'Spring' });
    expect(api.requests.some((r) => r.path.includes('/django-admin/'))).toBe(false);
  });

  test('REQ-01: after a success the form closes, the board shows the new release and its modal opens', async () => {
    const { api, user } = await open();
    await user.click(newRelease());
    await user.type(nameField(), 'Spring');
    await user.click(createButton());
    expect(await screen.findByRole('link', { name: 'Spring' })).toBeInTheDocument();
    expect(within(screen.getByRole('listitem', { name: 'Column proposed' })).getByRole('link', { name: 'Spring' })).toBeInTheDocument();
    expect(window.location.hash).toBe('#/tasks?project=alpha&item=rel1');
    expect(screen.queryByRole('form', { name: 'New release' })).toBeNull();
    expect(api.releaseWrites).toEqual([{ act: 'create', id: 'rel1', body: { project: 'alpha', name: 'Spring' } }]);
    expect(api.requests.some((r) => r.path.includes('/django-admin/'))).toBe(false);
  });

  test('REQ-01: "Create release" is disabled while the name is blank; "Keep as it is" closes and gives focus back', async () => {
    const { api, user } = await open();
    await user.click(newRelease());
    expect(createButton()).toBeDisabled();
    await user.type(nameField(), '   ');
    expect(createButton()).toBeDisabled();
    await user.type(nameField(), '{Enter}');
    expect(creates(api)).toHaveLength(0);
    await user.click(screen.getByRole('button', { name: 'Keep as it is' }));
    expect(screen.queryByRole('textbox', { name: 'Name' })).toBeNull();
    expect(newRelease()).toHaveFocus();
  });

  test('REQ-01: a double submit sends one request', async () => {
    const { api, user } = await open();
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    api.on(async (req) => {
      if (req.path === '/api/releases') await held;
      return undefined;
    });
    await user.click(newRelease());
    await user.type(nameField(), 'Spring');
    const form = screen.getByRole('form', { name: 'New release' });
    fireEvent.submit(form);
    fireEvent.submit(form);
    expect(createButton()).toBeDisabled();
    release();
    await screen.findByRole('link', { name: 'Spring' });
    expect(creates(api)).toHaveLength(1);
  });

  test("REQ-01: a refusal keeps the typed name and shows Core's sentence", async () => {
    const { api, user } = await open();
    api.on((req) => (req.path === '/api/releases' ? { status: 409, body: { error: 'conflict', message: 'A release is already open.' } } : undefined));
    await user.click(newRelease());
    await user.type(nameField(), 'Spring');
    await user.click(createButton());
    expect(await screen.findByRole('alert')).toHaveTextContent('A release is already open.');
    expect(nameField()).toHaveValue('Spring');
    expect(createButton()).toBeEnabled();
    expect(window.location.hash).toBe('#/tasks');
  });

  test('REQ-01: a lost answer keeps the name, says so, and reads the board again', async () => {
    const { api, user } = await open();
    api.on((req) => {
      if (req.path === '/api/releases') throw new TypeError('Failed to fetch');
      return undefined;
    });
    await user.click(newRelease());
    await user.type(nameField(), 'Spring');
    const before = api.requests.filter((r) => r.path === '/api/work-items?project=alpha').length;
    await user.click(createButton());
    expect(await screen.findByRole('alert')).toHaveTextContent('The release may or may not have been created. Look at the board before you create it again.');
    expect(nameField()).toHaveValue('Spring');
    await vi.waitFor(() => expect(api.requests.filter((r) => r.path === '/api/work-items?project=alpha').length).toBeGreaterThan(before));
  });

  test('REQ-01: changing the project closes the form, and the request then carries the new project', async () => {
    const { api, user } = await open();
    await user.click(newRelease());
    await user.type(nameField(), 'Spring');
    await user.selectOptions(screen.getByRole('combobox', { name: 'Project' }), 'beta');
    await screen.findByRole('link', { name: 'Beta bug' });
    expect(screen.queryByRole('form', { name: 'New release' })).toBeNull();
    await user.click(newRelease());
    expect(nameField()).toHaveValue('');
    await user.type(nameField(), 'Autumn');
    await user.click(createButton());
    await vi.waitFor(() => expect(creates(api)).toHaveLength(1));
    expect(JSON.parse(String(creates(api)[0].body))).toEqual({ project: 'beta', name: 'Autumn' });
  });

  test('REQ-01: the control shows beside the board even with the filters hidden, and not before a project is open', async () => {
    mockApi({ username: 'alice', workItems: [] });
    renderApp('#/tasks');
    await screen.findByText('No work items.');
    expect(screen.queryByRole('button', { name: 'New release' })).toBeNull();
    cleanup();
    const { user } = await open();
    await user.click(screen.getByRole('button', { name: /^Filters/ }));
    expect(newRelease()).toBeInTheDocument();
  });
});
