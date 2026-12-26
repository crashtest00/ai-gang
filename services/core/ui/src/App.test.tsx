import { screen, within } from '@testing-library/react';
import { mockApi, renderApp } from './testing/mockApi';

// The overview's activity read (Delivery Monitoring REQ-08) answers no rows here.
vi.mock('./platform/activity', async (actual) => ({ ...(await actual<typeof import('./platform/activity')>()), readActivity: () => Promise.resolve([]) }));

const WORK = [
  { id: 'w1', project: 'alpha', type: 'story', display_name: 'Story one', status: 'ready', assignee_user: 'alice', assignee_agent_id: null, priority: 2 },
];

test('with no view in the fragment the overview shows, inside the shell', async () => {
  mockApi({ workItems: WORK });
  renderApp('');
  expect(await screen.findByRole('heading', { name: 'Overview' })).toBeInTheDocument();
  const nav = screen.getByRole('navigation', { name: 'Views' });
  expect(within(nav).getByRole('link', { name: 'Overview' })).toHaveAttribute('aria-current', 'page');
  expect(within(nav).getByRole('link', { name: 'Tasks' })).not.toHaveAttribute('aria-current');
});

test("the shell shows the session's username, and links to the admin and to log out", async () => {
  mockApi({ username: 'alice' });
  renderApp('#/overview');
  expect(await screen.findByLabelText('Signed in as')).toHaveTextContent('alice');
  expect(screen.getByRole('link', { name: 'Admin' })).toHaveAttribute('href', '/django-admin/');
  expect(screen.getByRole('link', { name: 'Log out' })).toHaveAttribute('href', '/accounts/logout/');
});

test('the page has no password field and no input bound to a name', async () => {
  mockApi({ workItems: WORK, files: { 'git/library/strategy/a.md': 'Hi\n' } });
  const user = renderApp('#/overview');
  for (const name of ['Overview', 'Tasks', 'Documents']) {
    await user.click(await screen.findByRole('link', { name }));
    expect(document.querySelector('input[type="password"]')).toBeNull();
    expect(document.querySelector('input[name*="name" i], input[aria-label*="name" i]')).toBeNull();
  }
});

test('each view opens in one click from any other, and the current one is marked', async () => {
  mockApi({ workItems: WORK, files: { 'git/library/strategy/a.md': 'Hi\n' } });
  const user = renderApp('#/overview');
  await screen.findByRole('heading', { name: 'Overview' });
  await user.click(screen.getByRole('link', { name: 'Tasks' }));
  expect(await screen.findByRole('heading', { name: 'Tasks' })).toBeInTheDocument();
  expect(screen.getByRole('link', { name: 'Tasks' })).toHaveAttribute('aria-current', 'page');
  await user.click(screen.getByRole('link', { name: 'Documents' }));
  expect(await screen.findByRole('navigation', { name: 'Documents' })).toBeInTheDocument();
  expect(screen.getByRole('link', { name: 'Documents' })).toHaveAttribute('aria-current', 'page');
  await user.click(screen.getByRole('link', { name: 'Ontology' }));
  expect(await screen.findByRole('heading', { name: 'Ontology' })).toBeInTheDocument();
  expect(screen.getByRole('link', { name: 'Ontology' })).toHaveAttribute('aria-current', 'page');
  await user.click(screen.getByRole('link', { name: 'Workflow' }));
  expect(await screen.findByRole('heading', { name: 'Workflow' })).toBeInTheDocument();
  expect(screen.getByRole('link', { name: 'Workflow' })).toHaveAttribute('aria-current', 'page');
  await user.click(screen.getByRole('link', { name: 'Prototypes' }));
  expect(await screen.findByRole('heading', { name: 'Prototypes' })).toBeInTheDocument();
  expect(screen.getByRole('link', { name: 'Prototypes' })).toHaveAttribute('aria-current', 'page');
  await user.click(screen.getByRole('link', { name: 'Overview' }));
  expect(await screen.findByRole('heading', { name: 'Overview' })).toBeInTheDocument();
});

test('a fragment naming the task view and a project opens that board', async () => {
  mockApi({ workItems: [...WORK, { ...WORK[0], id: 'w2', project: 'beta', display_name: 'Beta item' }] });
  renderApp('#/tasks?project=beta');
  expect(await screen.findByRole('link', { name: 'Beta item' })).toBeInTheDocument();
  expect(screen.queryByRole('link', { name: 'Story one' })).toBeNull();
  expect(screen.getByRole('combobox', { name: 'Project' })).toHaveValue('beta');
});

test('without a session the page shows only the login link, with next set to /', async () => {
  const api = mockApi();
  api.on((req) => (req.path === '/api/me' ? { status: 401, body: { error: 'log in', login: '/accounts/login/' } } : undefined));
  renderApp('#/tasks');
  const link = await screen.findByRole('link', { name: 'Log in to Vertair' });
  expect(link).toHaveAttribute('href', '/accounts/login/?next=%2F');
  expect(screen.getAllByRole('link')).toHaveLength(1);
  expect(screen.queryByRole('navigation')).toBeNull();
});

test('a 403 naming enrolment shows only that link', async () => {
  const api = mockApi();
  api.on((req) => (req.path === '/api/me' ? { status: 403, body: { error: 'enrol', enrol: '/accounts/two-factor/setup/' } } : undefined));
  renderApp('');
  const link = await screen.findByRole('link', { name: 'Set up your second factor' });
  expect(link).toHaveAttribute('href', '/accounts/two-factor/setup/');
  expect(screen.getAllByRole('link')).toHaveLength(1);
});

test("any other 403 shows Core's error and the log-out link, and no view", async () => {
  const api = mockApi();
  api.on((req) => (req.path === '/api/me' ? { status: 403, body: { error: 'This account may not use the library.' } } : undefined));
  renderApp('#/documents');
  expect(await screen.findByRole('alert')).toHaveTextContent('This account may not use the library.');
  expect(screen.getByRole('link', { name: 'Log out' })).toHaveAttribute('href', '/accounts/logout/');
  expect(screen.queryByRole('navigation')).toBeNull();
});

test('a gate answered by a later call replaces the view', async () => {
  const api = mockApi({ workItems: WORK });
  api.on((req) => (req.path.startsWith('/api/work-items') ? { status: 401, body: { error: 'expired', login: '/accounts/login/' } } : undefined));
  renderApp('#/tasks');
  expect(await screen.findByRole('link', { name: 'Log in to Vertair' })).toBeInTheDocument();
  expect(screen.queryByRole('heading', { name: 'Tasks' })).toBeNull();
});

test('the overview, tasks and documents views call only the library API', async () => {
  const api = mockApi({ workItems: WORK, files: { 'git/library/strategy/a.md': 'Hi ![p](p.png)\n', 'git/library/strategy/p.png': 'x' } });
  const user = renderApp('#/overview');
  await screen.findByRole('heading', { name: 'Overview' });
  await user.click(screen.getByRole('link', { name: 'Tasks' }));
  await screen.findByRole('link', { name: 'Story one' });
  await user.click(screen.getByRole('link', { name: 'Documents' }));
  await user.click(await screen.findByRole('button', { name: /a\.md/ }));
  await screen.findByTestId('editor');
  expect(api.requests.length).toBeGreaterThan(4);
  for (const r of api.requests) expect(r.path.startsWith('/api/')).toBe(true);
});

describe('the view links on a narrow window (BF-091)', () => {
  afterEach(() => {
    // jsdom has no scrollTo on elements; the test lends one.
    delete (Element.prototype as Partial<Element>).scrollTo;
  });

  test('the current link is marked and brought into sight by scrolling the list of links, not the page', async () => {
    const scrollTo = vi.fn();
    Object.defineProperty(Element.prototype, 'scrollTo', { value: scrollTo, configurable: true, writable: true });
    const pageScroll = vi.spyOn(window, 'scrollTo').mockImplementation(() => undefined);
    mockApi({ workItems: WORK });
    const user = renderApp('#/overview');
    const nav = await screen.findByRole('navigation', { name: 'Views' });
    await vi.waitFor(() => expect(scrollTo.mock.contexts).toContain(nav));
    scrollTo.mockClear();
    await user.click(within(nav).getByRole('link', { name: 'Prototypes' }));
    expect(await screen.findByRole('heading', { name: 'Prototypes' })).toBeInTheDocument();
    expect(within(nav).getByRole('link', { name: 'Prototypes' })).toHaveAttribute('aria-current', 'page');
    await vi.waitFor(() => expect(scrollTo).toHaveBeenCalled());
    expect(scrollTo.mock.contexts.every((c) => c === nav)).toBe(true);
    expect(scrollTo.mock.calls[0][0]).toEqual(expect.objectContaining({ left: expect.any(Number) }));
    expect(pageScroll).not.toHaveBeenCalled();
    pageScroll.mockRestore();
  });

  test('without scroll functions, as in jsdom, changing the view still works', async () => {
    mockApi({ workItems: WORK });
    const user = renderApp('#/overview');
    await screen.findByRole('heading', { name: 'Overview' });
    await user.click(screen.getByRole('link', { name: 'Tasks' }));
    expect(await screen.findByRole('heading', { name: 'Tasks' })).toBeInTheDocument();
  });

  test('the links keep their order and names, and never wrap or shrink', async () => {
    mockApi({ workItems: WORK });
    renderApp('#/overview');
    const nav = await screen.findByRole('navigation', { name: 'Views' });
    const links = within(nav).getAllByRole('link');
    expect(links.map((l) => l.textContent?.split(' ')[0])).toEqual(['Overview', 'Tasks', 'Decisions', 'Documents', 'Ontology', 'Workflow', 'Prototypes']);
    for (const l of links) expect(l).toHaveClass('shrink-0', 'whitespace-nowrap');
    expect(nav).toHaveClass('overflow-x-auto', 'min-w-0');
  });
});

describe('the Search button (Universal Search REQ-01)', () => {
  const views = ['#/overview', '#/tasks', '#/decisions', '#/documents', '#/graph', '#/workflow', '#/prototypes'];

  test.each(views)('%s has exactly one button named Search, in the header, directly after the product name and outside the list of views', async (hash) => {
    mockApi({ workItems: WORK, files: { 'git/library/strategy/a.md': 'Hi\n' } });
    renderApp(hash);
    const header = await screen.findByRole('banner');
    await screen.findByLabelText('Signed in as');
    const buttons = within(header).getAllByRole('button', { name: 'Search' });
    expect(buttons).toHaveLength(1);
    const [button] = buttons;
    // Any other button of that name is a view's own: the ontology view submits its graph search with one.
    for (const other of screen.getAllByRole('button', { name: 'Search' })) if (other !== button) expect(screen.getByRole('main').contains(other)).toBe(true);
    expect(screen.getByRole('navigation', { name: 'Views' }).contains(button)).toBe(false);
    expect(button.previousElementSibling).toHaveTextContent('Vertair');
    // Before the list of views, so that it stands before it on a wide window and in the first row on a narrow one.
    expect(button.compareDocumentPosition(screen.getByRole('navigation', { name: 'Views' })) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(button).toHaveClass('shrink-0', 'whitespace-nowrap');
  });

  test('the first row of a narrow header cannot wrap: the username starts from no width and grows, and the spacer takes no part', async () => {
    mockApi({ username: 'a-username-of-thirty-chars-xyz' });
    renderApp('#/overview');
    const name = await screen.findByLabelText('Signed in as');
    expect(name).toHaveTextContent('a-username-of-thirty-chars-xyz');
    expect(name).toHaveClass('basis-0', 'grow', 'min-w-0', 'truncate', 'text-right', 'md:basis-auto', 'md:grow-0');
    const spacer = name.previousElementSibling!;
    expect(spacer).toHaveClass('hidden', 'md:block', 'md:flex-1');
    // The product name, Search, Admin and Log out are never cut.
    for (const el of [screen.getByText('Vertair'), screen.getByRole('button', { name: 'Search' }), screen.getByRole('link', { name: 'Admin' }), screen.getByRole('link', { name: 'Log out' })]) {
      expect(el).toHaveClass('shrink-0');
    }
  });

  test('the button opens the search panel, and the view behind stays mounted', async () => {
    mockApi({ workItems: WORK });
    const user = renderApp('#/tasks?project=alpha');
    const story = await screen.findByRole('link', { name: 'Story one' });
    await user.click(screen.getByRole('button', { name: 'Search' }));
    expect(await screen.findByRole('dialog', { name: 'Search' })).toBeInTheDocument();
    expect(story.isConnected).toBe(true);
  });
});
