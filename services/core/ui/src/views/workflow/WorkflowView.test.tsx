import { act, screen, waitFor, within } from '@testing-library/react';
import { mockApi, renderApp, type MockApi } from '../../testing/mockApi';
import { LIFECYCLE_STEPS } from './lifecycleFixture';
import { MINIMUM, mockWorkflow, type MockWorkflowOptions } from './mockWorkflow';

/**
 * Workflow View REQ-04 … REQ-06, through the whole page against a stand-in for Core's workflow routes (mockWorkflow).
 * The lifecycle answers come from the fixture in lifecycleFixture.ts, read from the built-in profile at Source e497d36.
 */

const item = (id: string, project: string, status: string) => ({
  id,
  project,
  status,
  type: 'story',
  display_name: `Item ${id}`,
  assignee_user: null,
  assignee_agent_id: null,
  priority: 1,
});
const ITEMS = [item('a1', 'alpha', 'ready'), item('a2', 'alpha', 'ready'), item('a3', 'alpha', 'in-progress'), item('a4', 'alpha', 'done'), item('a5', 'alpha', 'in-qa'), item('b1', 'beta', 'ready')];

async function setup(hash: string, options: MockWorkflowOptions = {}) {
  const api = mockApi({ workItems: ITEMS });
  const core = mockWorkflow(api, { custom: { alpha: [{ status: 'in-qa', baseline: 'in-review' }] }, items: ITEMS, ...options });
  const user = renderApp(hash);
  await screen.findByRole('heading', { name: 'Workflow' });
  return { api, core, user };
}

const graph = () => screen.findByTestId('status-graph');
const nodes = (root: HTMLElement) => [...root.querySelectorAll('[data-node]')].map((n) => n.getAttribute('data-node'));
const countOf = (root: HTMLElement, status: string) => root.querySelector(`[data-node="${status}"] [data-field="count"]`)!.textContent;

/** Every request the page sent goes to the library API. */
function onlyApiCalls(api: MockApi) {
  for (const r of api.requests) expect(r.path.startsWith('/api/')).toBe(true);
}

describe('the statuses tab (REQ-04)', () => {
  test('draws the ten minimum statuses in Core order, the custom one, a refines edge and the counts', async () => {
    const { api } = await setup('#/workflow?project=alpha&tab=statuses');
    const g = await graph();
    await waitFor(() => expect(countOf(g, 'ready')).toBe('2'));
    expect(nodes(g)).toEqual([...MINIMUM, 'in-qa']);
    expect(g.querySelector('[data-node="in-qa"]')).toHaveAttribute('data-kind', 'custom');
    expect(g.querySelectorAll('[data-edge]')).toHaveLength(1);
    expect(g.querySelector('[data-edge="in-qa->in-review"]')).toHaveTextContent('refines');
    // The counts equal the work-items read the page made for the project.
    const read = api.requests.find((r) => r.path === '/api/work-items?project=alpha')!;
    expect(read).toBeDefined();
    const expected: Record<string, number> = { ready: 2, 'in-progress': 1, done: 1, 'in-qa': 1, proposed: 0 };
    for (const [status, n] of Object.entries(expected)) expect(countOf(g, status)).toBe(String(n));
    onlyApiCalls(api);
  });

  test('draws no edge between statuses and says no transition graph is declared', async () => {
    await setup('#/workflow?project=alpha');
    const g = await graph();
    for (const e of g.querySelectorAll('[data-edge]')) expect(e.getAttribute('data-edge')).toMatch(/^in-qa->/);
    expect(screen.getByText(/No transition graph is declared/)).toHaveTextContent(/checked only by the status vocabulary and Core's existing gates/);
  });

  test('a project with no custom status draws the ten alone', async () => {
    await setup('#/workflow?project=beta');
    const g = await graph();
    await waitFor(() => expect(countOf(g, 'ready')).toBe('1'));
    expect(nodes(g)).toEqual(MINIMUM);
    expect(g.querySelectorAll('[data-edge]')).toHaveLength(0);
  });

  test('the project picker lists the projects of the work-items answer and the choice enters the fragment', async () => {
    const { user } = await setup('#/workflow');
    const picker = await screen.findByRole('combobox', { name: 'Project' });
    expect(within(picker).getAllByRole('option').map((o) => o.textContent)).toEqual(['alpha', 'beta']);
    await user.selectOptions(picker, 'beta');
    expect(window.location.hash).toBe('#/workflow?project=beta&tab=statuses');
  });

  test("after a quick project switch, the first project's late answer does not replace the second project's graph", async () => {
    const api = mockApi({ workItems: ITEMS });
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    // Holds the first read of alpha's statuses until released, then lets mockWorkflow answer it.
    let heldOnce = false;
    api.on(async (req) => {
      if (req.method === 'GET' && req.path === '/api/projects/alpha/statuses' && !heldOnce) {
        heldOnce = true;
        await held;
      }
      return undefined;
    });
    mockWorkflow(api, { custom: { alpha: [{ status: 'in-qa', baseline: 'in-review' }] }, items: ITEMS });
    const user = renderApp('#/workflow?project=alpha&tab=statuses');
    await screen.findByRole('heading', { name: 'Workflow' });
    await waitFor(() => expect(heldOnce).toBe(true));
    await user.selectOptions(await screen.findByRole('combobox', { name: 'Project' }), 'beta');
    const g = await graph();
    await waitFor(() => expect(countOf(g, 'ready')).toBe('1'));
    await act(async () => {
      release();
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    const after = await graph();
    expect(nodes(after)).toEqual(MINIMUM);
    expect(countOf(after, 'ready')).toBe('1');
  });

  test("a write begun on one project does not redraw the tab after a switch to another project", async () => {
    const api = mockApi({ workItems: ITEMS });
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    // Holds alpha's PUT until released, then lets mockWorkflow answer it.
    let heldPut = false;
    api.on(async (req) => {
      if (req.method === 'PUT' && req.path === '/api/projects/alpha/statuses/in-uat') {
        heldPut = true;
        await held;
      }
      return undefined;
    });
    mockWorkflow(api, { custom: { alpha: [{ status: 'in-qa', baseline: 'in-review' }] }, items: ITEMS });
    const user = renderApp('#/workflow?project=alpha&tab=statuses');
    await screen.findByRole('heading', { name: 'Workflow' });
    await graph();
    await user.type(await screen.findByRole('textbox', { name: 'New status' }), 'in-uat');
    await user.click(screen.getByRole('button', { name: 'Add status' }));
    await waitFor(() => expect(heldPut).toBe(true));
    await user.selectOptions(await screen.findByRole('combobox', { name: 'Project' }), 'beta');
    await waitFor(async () => expect(countOf(await graph(), 'ready')).toBe('1'));
    await act(async () => {
      release();
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    const after = await graph();
    expect(nodes(after)).toEqual(MINIMUM);
    expect(countOf(after, 'ready')).toBe('1');
  });

  test('clicking a count opens the task view filtered to the project and the status', async () => {
    const { user } = await setup('#/workflow?project=alpha');
    await graph();
    await user.click(await screen.findByRole('link', { name: 'ready: 2 items' }));
    expect(window.location.hash).toBe('#/tasks?project=alpha&status=ready');
    expect(await screen.findByRole('heading', { name: 'Tasks' })).toBeInTheDocument();
    expect(await screen.findByRole('link', { name: 'Item a1' })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Item a3' })).toBeNull();
  });
});

describe('the editor (REQ-05)', () => {
  const written = (api: MockApi) => api.requests.filter((r) => r.method !== 'GET' && r.path.startsWith('/api/projects'));

  test('minimum statuses offer no edit control', async () => {
    await setup('#/workflow?project=alpha');
    const g = await graph();
    expect(g.querySelectorAll('button, select, input')).toHaveLength(0);
    expect(screen.getAllByRole('button', { name: /^Remove / })).toHaveLength(1);
  });

  test('adds, changes and removes a custom status, redrawing from the read after each', async () => {
    const { api, core, user } = await setup('#/workflow?project=alpha');
    await graph();
    await user.type(await screen.findByRole('textbox', { name: 'New status' }), 'in-uat');
    await user.selectOptions(screen.getByRole('combobox', { name: 'Baseline' }), 'in-progress');
    await user.click(screen.getByRole('button', { name: 'Add status' }));
    await waitFor(() => expect(nodes(document.body)).toContain('in-uat'));
    let w = written(api);
    expect(w[0].method).toBe('PUT');
    expect(w[0].path).toBe('/api/projects/alpha/statuses/in-uat');
    expect(JSON.parse(String(w[0].body))).toEqual({ baseline: 'in-progress' });
    expect(w[0].headers.get('X-CSRFToken')).toBe('tok');
    expect(document.querySelector('[data-edge="in-uat->in-progress"]')).not.toBeNull();
    expect(screen.getByRole('textbox', { name: 'New status' })).toHaveValue('');

    await user.selectOptions(screen.getByRole('combobox', { name: 'Baseline of in-uat' }), 'done');
    await waitFor(() => expect(document.querySelector('[data-edge="in-uat->done"]')).not.toBeNull());
    expect(document.querySelector('[data-edge="in-uat->in-progress"]')).toBeNull();
    expect(JSON.parse(String(written(api)[1].body))).toEqual({ baseline: 'done' });

    await user.click(screen.getByRole('button', { name: 'Remove in-uat' }));
    await waitFor(() => expect(nodes(document.body)).not.toContain('in-uat'));
    w = written(api);
    expect(w[2].method).toBe('DELETE');
    expect(w[2].path).toBe('/api/projects/alpha/statuses/in-uat');
    expect(core.customOf('alpha').map((c) => c.status)).toEqual(['in-qa']);
    onlyApiCalls(api);
  });

  test("shows Core's refusal text for a removal an item blocks, and keeps the node", async () => {
    const { user } = await setup('#/workflow?project=alpha');
    await graph();
    await user.click(await screen.findByRole('button', { name: 'Remove in-qa' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('1 work item of alpha carry in-qa; move them first.');
    expect(nodes(document.body)).toContain('in-qa');
  });

  test("shows Core's 400 text for a status Core refuses", async () => {
    const { user } = await setup('#/workflow?project=alpha');
    await graph();
    await user.type(await screen.findByRole('textbox', { name: 'New status' }), 'done');
    await user.click(screen.getByRole('button', { name: 'Add status' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('done is not a valid custom status name.');
  });

  test("a write Core answers 403 without a coded message reaches the shell's gate, which shows Core's text", async () => {
    const { user, core } = await setup('#/workflow?project=alpha');
    await graph();
    core.state.forbidWrites = true;
    await user.click(await screen.findByRole('button', { name: 'Remove in-qa' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('You lack the permission to change a project status.');
    // A 403 without a coded message is the session's own refusal (platform/api.ts gateOf), so the shell's gate shows it.
    expect(screen.getByRole('link', { name: 'Log out' })).toBeInTheDocument();
  });
});

describe('the lifecycle tab (REQ-06)', () => {
  test('draws one node per step in order, each joined to the next, and says the lifecycle ships with Vertair', async () => {
    const { api, core } = await setup('#/workflow?tab=lifecycle');
    const list = await screen.findByTestId('lifecycle-graph');
    const orders = [...list.querySelectorAll('[data-step]')].map((s) => Number(s.getAttribute('data-step')));
    expect(orders).toEqual(LIFECYCLE_STEPS.map((s) => s.order));
    expect(orders).toEqual([1, 2, 4, 6, 7]);
    expect(within(list).getAllByRole('button').map((b) => b.textContent)).toEqual(LIFECYCLE_STEPS.map((s) => s.label));
    expect([...list.querySelectorAll('[data-edge]')].map((e) => e.getAttribute('data-edge'))).toEqual(['1->2', '2->4', '4->6', '6->7']);
    expect(screen.getByText(/ships with Vertair/)).toBeInTheDocument();
    expect(core.lifecycleReads).toEqual(['/api/semantics/lifecycle']);
    onlyApiCalls(api);
  });

  test('selecting a step shows what it produces, its sections, work, checks and model', async () => {
    const { user } = await setup('#/workflow?tab=lifecycle');
    await user.click(await screen.findByRole('button', { name: 'Draft the PRD' }));
    const panel = screen.getByRole('complementary', { name: 'Step' });
    expect(within(panel).getByText('Major-version PRD')).toBeInTheDocument();
    const sections = within(within(panel).getByText('Required sections').parentElement!).getAllByRole('listitem').map((l) => l.textContent);
    expect(sections).toEqual(['Product Contract', 'Problem', 'Intended Users', 'Goals', 'Success Measures', 'Non-Goals', 'Compatibility and Product Boundaries', 'Release-Wide Acceptance Criteria', 'Risks']);
    expect(within(panel).getByText('AdjudicateWork')).toBeInTheDocument();
    expect(within(panel).getByText('vendor-terms')).toBeInTheDocument();
    expect(within(panel).getByText(/A new or edited PRD, release brief or feature specification/)).toBeInTheDocument();
    // A step with no model shows none; one with a model shows it.
    expect(panel.querySelector('[data-field="model"]')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Run the Shovel Ready audit until it passes' }));
    expect(screen.getByRole('complementary', { name: 'Step' }).querySelector('[data-field="model"]')).toHaveTextContent('model-a');
  });

  test('has no control that writes the lifecycle and sends only reads', async () => {
    const { api, user } = await setup('#/workflow?tab=lifecycle');
    await user.click(await screen.findByRole('button', { name: 'Draft feature docs' }));
    const section = screen.getByRole('region', { name: 'Lifecycle' });
    expect(section.querySelectorAll('input, select, textarea, form')).toHaveLength(0);
    expect(api.requests.filter((r) => r.method !== 'GET')).toHaveLength(0);
  });

  test('the tab switch is in the fragment', async () => {
    const { user } = await setup('#/workflow?project=alpha');
    await user.click(await screen.findByRole('tab', { name: 'Lifecycle' }));
    expect(window.location.hash).toBe('#/workflow?project=alpha&tab=lifecycle');
    expect(await screen.findByTestId('lifecycle-graph')).toBeInTheDocument();
  });
});
