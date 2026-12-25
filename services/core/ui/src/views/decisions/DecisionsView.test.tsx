import { cleanup, screen, waitFor, within } from '@testing-library/react';
import type { WorkItem } from '../../platform/workItems';
import { mockApi, renderApp } from '../../testing/mockApi';
import { answered, decision, mockDecisions } from './mockDecisions';

// The overview's activity read (Delivery Monitoring REQ-08) answers no rows here.
vi.mock('../../platform/activity', async (actual) => ({ ...(await actual<typeof import('../../platform/activity')>()), readActivity: () => Promise.resolve([]) }));

/** Decision Card REQ-03: the Decisions view and the number in the shell, through the whole page against the mocked API. */

const story = (project: string): WorkItem => ({ id: `s-${project}`, project, type: 'story', display_name: 'S', status: 'ready', assignee_user: null, assignee_agent_id: null, priority: 0 });

/** PRD AC-01's seed: two people, four open decisions (three for alice and one for bob), and one done. */
const SEED = [
  decision('a1', { created_at: '2026-12-20T01:00:00Z' }),
  decision('a2', { created_at: '2026-12-20T02:00:00Z', project: 'beta' }),
  decision('a3', { created_at: '2026-12-20T03:00:00Z' }),
  decision('b1', { created_at: '2026-12-20T04:00:00Z', assignee_user: 'bob' }),
  answered('z1', '2', 'done', { created_at: '2026-12-19T00:00:00Z', status: 'done', outcome: 'recorded' }),
];

function setup(hash = '#/decisions', seed = SEED, options: Parameters<typeof mockDecisions>[2] = {}) {
  const api = mockApi({ workItems: [story('alpha'), story('beta'), story('gamma')] });
  const core = mockDecisions(api, seed, options);
  return { api, core, user: renderApp(hash) };
}

const rows = async (ids: string[]) => {
  await waitFor(() => expect([...document.querySelectorAll('[data-decision]')].map((r) => r.getAttribute('data-decision'))).toEqual(ids));
};
const row = (id: string) => document.querySelector<HTMLElement>(`[data-decision="${id}"]`)!;
const waitingCount = () => document.querySelector('[data-field="waiting"]')?.textContent;

describe('REQ-03: the Decisions view', () => {
  it('lists the open decisions put to the person, oldest first, with each field; the filters show everyone and the closed ones', async () => {
    const { user } = setup();
    await rows(['a1', 'a2', 'a3']);
    expect(row('a2').querySelector('[data-field="question"]')).toHaveTextContent('Question a2');
    expect(row('a2').querySelector('[data-field="project"]')).toHaveTextContent('beta');
    expect(row('a2').querySelector('[data-field="assignee"]')).toHaveTextContent('alice');
    expect(row('a2').querySelector('[data-field="age"]')).toHaveTextContent(/ago$/);
    expect(row('a2').querySelector('[data-field="outcome"]')).toHaveTextContent('Waiting for an answer');
    await user.click(screen.getByRole('checkbox', { name: 'Assigned to me' }));
    await rows(['a1', 'a2', 'a3', 'b1']);
    expect(window.location.hash).toBe('#/decisions?mine=0');
    await user.click(screen.getByRole('checkbox', { name: 'Include closed decisions' }));
    await rows(['a1', 'a2', 'a3', 'b1', 'z1']);
    expect(row('z1').querySelector('[data-field="outcome"]')).toHaveTextContent('Recorded');
  });

  it('lists a decision with no description beside the others', async () => {
    setup('#/decisions', [decision('a1'), decision('n1', { description: null, created_at: '2026-12-21T00:00:00Z' })]);
    await rows(['a1', 'n1']);
    expect(row('n1').querySelector('[data-field="outcome"]')).toHaveTextContent('Waiting for an answer');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('takes its filters from the fragment, so that a reload keeps them', async () => {
    setup('#/decisions?project=alpha&mine=0&closed=1');
    await rows(['a1', 'a3', 'b1', 'z1']);
    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Project' })).toHaveValue('alpha'));
    expect(screen.getByRole('checkbox', { name: 'Assigned to me' })).not.toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'Include closed decisions' })).toBeChecked();
  });

  it('offers a project that has work items and no decision', async () => {
    const { user } = setup();
    await user.selectOptions(await screen.findByRole('combobox', { name: 'Project' }), await screen.findByRole('option', { name: 'gamma' }));
    expect(await screen.findByText('No decisions.')).toBeInTheDocument();
    expect(window.location.hash).toBe('#/decisions?project=gamma');
  });

  it('puts open decisions first, then the answers not yet recorded, then the rest, and does not count a re-presented one', async () => {
    setup('#/decisions', [
      answered('r1', '4', 'done', { outcome: 're-presented', rePresentedBy: 'o2', created_at: '2026-12-01T00:00:00Z' }),
      answered('t1', '2', 'ready', { created_at: '2026-12-02T00:00:00Z' }),
      decision('o1', { created_at: '2026-12-03T00:00:00Z' }),
      decision('o2', { created_at: '2026-12-04T00:00:00Z' }),
    ]);
    await rows(['o1', 'o2', 't1', 'r1']);
    expect(row('r1').querySelector('[data-field="outcome"]')).toHaveTextContent('Re-presented');
    await waitFor(() => expect(waitingCount()).toBe('2'));
  });

  it('says Closed without an answer for a closed one, a custom closed status included', async () => {
    setup('#/decisions?closed=1', [decision('o1'), decision('x1', { status: 'dropped' })], { closedStatuses: ['dropped'] });
    await rows(['o1', 'x1']);
    expect(row('x1').querySelector('[data-field="outcome"]')).toHaveTextContent('Closed without an answer.');
    expect(row('o1').querySelector('[data-field="outcome"]')).toHaveTextContent('Waiting for an answer');
  });

  it('opens a row in the modal without reading the list again; an answer then changes the row and the number without a reload', async () => {
    const { api, user } = setup('#/decisions?project=alpha');
    await rows(['a1', 'a3']);
    await waitFor(() => expect(waitingCount()).toBe('3'));
    const lists = () => api.requests.filter((r) => r.path.startsWith('/api/decisions?')).length;
    const before = lists();
    await user.click(within(row('a1')).getByRole('link'));
    expect(window.location.hash).toBe('#/decisions?project=alpha&item=a1');
    await waitFor(() => expect(document.querySelector('[data-option="2"]')).not.toBeNull());
    expect(lists()).toBe(before);
    await user.click(document.querySelector('[data-option="2"]')!);
    await waitFor(() => expect(waitingCount()).toBe('2'));
    await rows(['a3', 'a1']);
    expect(row('a1').querySelector('[data-field="outcome"]')).toHaveTextContent('Answer taken: option 2. Waiting to be recorded');
  });

  it('shows why when the list cannot be read', async () => {
    const api = mockApi();
    api.on((req) => (req.path.startsWith('/api/decisions') ? { status: 500, body: { error: 'x', message: 'Core is down.' } } : undefined));
    renderApp('#/decisions');
    expect(await screen.findByRole('alert')).toHaveTextContent('Core is down');
  });
});

describe('REQ-13: the number of each decision in the list', () => {
  it('shows "Decision N" in each row, before the question, and no number for a decision from an older Core', async () => {
    const old = decision('a2', { created_at: '2026-12-20T02:00:00Z' });
    delete old.decisionNumber;
    setup('#/decisions', [decision('a1', { created_at: '2026-12-20T01:00:00Z', decisionNumber: 3 }), old]);
    await rows(['a1', 'a2']);
    const number = row('a1').querySelector('[data-field="decision-number"]')!;
    expect(number).toHaveTextContent(/^Decision 3$/);
    expect(number.compareDocumentPosition(row('a1').querySelector('[data-field="question"]')!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(row('a2').querySelector('[data-field="decision-number"]')).toBeNull();
    expect(row('a2').textContent).not.toContain('undefined');
  });
});

describe('REQ-03: the number beside the Decisions entry', () => {
  it('counts the open decisions put to the person in every project, on any view, and reads again on a change of view', async () => {
    const { core, user } = setup('#/tasks');
    await waitFor(() => expect(waitingCount()).toBe('3'));
    core.change('b1', { assignee_user: 'alice' });
    await user.click(screen.getByRole('link', { name: 'Overview' }));
    await waitFor(() => expect(waitingCount()).toBe('4'));
  });

  it('shows no number when the read fails, and the page still works', async () => {
    const api = mockApi();
    api.on((req) => (req.path.startsWith('/api/decisions') ? { status: 500, body: { error: 'x' } } : undefined));
    renderApp('#/tasks');
    expect(await screen.findByRole('heading', { name: 'Tasks' })).toBeInTheDocument();
    await waitFor(() => expect(api.requests.some((r) => r.path === '/api/decisions?assignee=me')).toBe(true));
    expect(waitingCount()).toBeUndefined();
    expect(screen.getByRole('link', { name: 'Decisions' })).toBeInTheDocument();
  });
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
  const lists = (api: ReturnType<typeof mockApi>) => api.requests.filter((r) => r.path.startsWith('/api/decisions?')).length;

  it('in a wide window the filters start shown; hiding them makes no read and leaves the address', async () => {
    const { api, user } = setup('#/decisions?project=alpha');
    await rows(['a1', 'a3']);
    expect(filtersButton()).toHaveAttribute('aria-expanded', 'true');
    expect(filtersButton()).toHaveAttribute('aria-controls', screen.getByRole('form', { name: 'Filters' }).id);
    const before = lists(api);
    await user.click(filtersButton());
    expect(filtersButton()).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('form', { name: 'Filters' })).toBeNull();
    expect(screen.queryByRole('checkbox', { name: 'Assigned to me' })).toBeNull();
    await rows(['a1', 'a3']);
    await user.click(filtersButton());
    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Project' })).toHaveValue('alpha'));
    expect(lists(api)).toBe(before);
    expect(window.location.hash).toBe('#/decisions?project=alpha');
  });

  it('in a narrow window the filters start hidden and the list is still shown', async () => {
    narrowWindow();
    const { user } = setup();
    await rows(['a1', 'a2', 'a3']);
    expect(filtersButton()).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('checkbox', { name: 'Assigned to me' })).toBeNull();
    await user.click(filtersButton());
    expect(screen.getByRole('checkbox', { name: 'Assigned to me' })).toBeChecked();
  });

  it('counts each filter that differs from the view with no filter in the address', async () => {
    setup();
    await rows(['a1', 'a2', 'a3']);
    expect(filtersButton()).toHaveTextContent(/^Filters$/);
    cleanup();
    setup('#/decisions?project=alpha&mine=0&closed=1');
    await rows(['a1', 'a3', 'b1', 'z1']);
    expect(filtersButton()).toHaveTextContent(/^Filters \(3\)$/);
    cleanup();
    setup('#/decisions?closed=1');
    await rows(['a1', 'a2', 'a3', 'z1']);
    expect(filtersButton()).toHaveTextContent(/^Filters \(1\)$/);
  });
});
