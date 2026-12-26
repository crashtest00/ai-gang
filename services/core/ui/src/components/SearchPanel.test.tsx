import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { vi } from 'vitest';
import { mockApi, renderApp, type MockApi, type MockOptions } from '../testing/mockApi';
import type { DocumentResult, ItemResult, SearchAnswer } from '../platform/search';

// The overview's activity read (Delivery Monitoring REQ-08) answers no rows here.
vi.mock('../platform/activity', async (actual) => ({ ...(await actual<typeof import('../platform/activity')>()), readActivity: () => Promise.resolve([]) }));

vi.setConfig({ testTimeout: 30000 });

const ITEMS = [
  { id: 'w1', project: 'alpha', type: 'story', display_name: 'Backup story', status: 'ready', assignee_user: 'alice', assignee_agent_id: null, priority: 2 },
  { id: 'd1', project: 'alpha', type: 'task', display_name: 'Where do backups go?', status: 'blocked', assignee_user: 'alice', assignee_agent_id: null, priority: 0 },
];
const DECISION: ItemResult = { id: 'd1', external_key: null, display_name: 'Where do backups go?', type: 'task', status: 'blocked', project: 'alpha', matched: 'name' };
const STORY: ItemResult = { id: 'w1', external_key: 'ALPHA-7', display_name: 'Backup story', type: 'story', status: 'ready', project: 'alpha', matched: 'text' };
const RUNBOOK: DocumentResult = { ref: 'git/library/ops/backup.md', id: 'doc1', name: 'library/ops/backup.md', documentType: 'Runbook', status: 'approved', matched: 'text' };
const ANSWER: SearchAnswer = {
  decisions: { total: 1, results: [DECISION] },
  workItems: { total: 1, results: [STORY] },
  documents: { total: 1, results: [RUNBOOK] },
};
const FILES = { 'git/library/ops/backup.md': 'Backups go to the vault.\n', 'git/library/docs/a.md': 'A document\n' };
const TASKS = '#/tasks?project=alpha';

/** jsdom lets an element inside `[inert]` take focus; a browser does not. Every test here keeps the browser's rule. */
let focusSpy: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  const focus = HTMLElement.prototype.focus;
  focusSpy = vi.spyOn(HTMLElement.prototype, 'focus').mockImplementation(function (this: HTMLElement, options?: FocusOptions) {
    if (!this.closest('[inert]')) focus.call(this, options);
  });
});
afterEach(() => {
  focusSpy.mockRestore();
  vi.useRealTimers();
});

const searches = (api: MockApi) => api.requests.filter((r) => r.path.split('?')[0] === '/api/search');
const listReads = (api: MockApi) => api.requests.filter((r) => r.path.split('?')[0] === '/api/work-items').length;
const panel = () => screen.findByRole('dialog', { name: 'Search' });
const headerButton = () => within(screen.getByRole('banner')).getByRole('button', { name: 'Search' });
const field = () => screen.getByRole('textbox', { name: 'Words to find' });
const submitButton = async () => within(await panel()).getByRole('button', { name: 'Search' });
/** The panel's results; the task board behind holds the same names. */
const results = () => within(screen.getByTestId('search-results'));
const heading = (name: string) => screen.findByRole('heading', { name: new RegExp(`^${name}`) });

function setup(hash: string, options: MockOptions = {}) {
  const api = mockApi({ workItems: ITEMS, files: FILES, search: ANSWER, ...options });
  const user = renderApp(hash);
  return { api, user };
}

/** Opens the panel by the header's button, types `text` and submits it. */
async function searchFor(user: ReturnType<typeof renderApp>, text: string) {
  await user.click(await screen.findByRole('button', { name: 'Search' }));
  await panel();
  await user.type(field(), text);
  await user.click(await submitButton());
}

/** A promise the test settles itself. */
function later<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('REQ-02: submit, not typing', () => {
  test('ten typed characters send no request; one submit sends one', async () => {
    const { api, user } = setup(TASKS);
    await screen.findByRole('link', { name: 'Backup story' });
    await user.click(headerButton());
    const d = await panel();
    expect(d).toHaveAttribute('aria-modal', 'true');
    expect(field()).toHaveFocus();
    await user.type(field(), 'backupvaul');
    expect(field()).toHaveValue('backupvaul');
    expect(searches(api)).toHaveLength(0);
    await user.click(await submitButton());
    await waitFor(() => expect(searches(api)).toHaveLength(1));
    expect(searches(api)[0].path).toBe('/api/search?q=backupvaul');
    expect(await results().findByRole('link', { name: 'Backup story' })).toBeInTheDocument();
  });

  test('Enter submits, as the form does for a phone keyboard\'s search key', async () => {
    const { api, user } = setup(TASKS);
    await user.click(await screen.findByRole('button', { name: 'Search' }));
    await panel();
    expect(field()).toHaveAttribute('enterkeyhint', 'search');
    await user.type(field(), 'backup{Enter}');
    await waitFor(() => expect(searches(api)).toHaveLength(1));
  });

  test('an empty field and one with only spaces send nothing and change no fragment', async () => {
    const { api, user } = setup(TASKS);
    await user.click(await screen.findByRole('button', { name: 'Search' }));
    await user.click(await submitButton());
    await user.type(field(), '   {Enter}');
    await user.click(await submitButton());
    expect(searches(api)).toHaveLength(0);
    expect(window.location.hash).toBe(TASKS);
  });

  test('the same text twice sends two requests and adds one history entry', async () => {
    const { api, user } = setup(TASKS);
    await screen.findByRole('link', { name: 'Backup story' });
    const entries = window.history.length;
    await searchFor(user, 'backup');
    await waitFor(() => expect(searches(api)).toHaveLength(1));
    await screen.findByRole('heading', { name: /^Documents/ });
    await user.click(await submitButton());
    await waitFor(() => expect(searches(api)).toHaveLength(2));
    await user.clear(field());
    await user.type(field(), ' backup {Enter}');
    await waitFor(() => expect(searches(api)).toHaveLength(3));
    expect(window.history.length).toBe(entries + 1);
    expect(window.location.hash).toBe(`${TASKS}&search=backup`);
  });
});

describe('REQ-02: close', () => {
  test.each(['button', 'Escape'] as const)('by the %s: the fragment loses search, the task list is not read again, and the focus is on the header button', async (how) => {
    const { api, user } = setup(TASKS);
    await screen.findByRole('link', { name: 'Backup story' });
    await searchFor(user, 'backup');
    expect(window.location.hash).toBe(`${TASKS}&search=backup`);
    await heading('Decisions');
    const reads = listReads(api);
    if (how === 'button') await user.click(within(await panel()).getByRole('button', { name: 'Close' }));
    else await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Search' })).toBeNull());
    expect(window.location.hash).toBe(TASKS);
    expect(listReads(api)).toBe(reads);
    expect(document.querySelector('[inert]')).toBeNull();
    await waitFor(() => expect(headerButton()).toHaveFocus());
  });

  test('a panel with nothing submitted changes no fragment, by opening or by closing', async () => {
    const { user } = setup(TASKS);
    await screen.findByRole('link', { name: 'Backup story' });
    const entries = window.history.length;
    await user.click(headerButton());
    await panel();
    expect(window.location.hash).toBe(TASKS);
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Search' })).toBeNull());
    expect(window.location.hash).toBe(TASKS);
    expect(window.history.length).toBe(entries);
    expect(headerButton()).toHaveFocus();
  });

  test('the view behind is inert while the panel is open, and Tab stays inside the panel', async () => {
    const { user } = setup(TASKS);
    await user.click(await screen.findByRole('button', { name: 'Search' }));
    const d = await panel();
    expect(screen.getByRole('navigation', { name: 'Views', hidden: true }).closest('[inert]')).not.toBeNull();
    expect(d.closest('[inert]')).toBeNull();
    for (let i = 0; i < 5; i++) {
      await user.tab();
      expect(d.contains(document.activeElement)).toBe(true);
    }
    await user.tab({ shift: true });
    expect(d.contains(document.activeElement)).toBe(true);
  });
});

describe('REQ-03: the search is part of the fragment', () => {
  test('"backup" and " backup " on the task view give the same fragment; close gives the first again', async () => {
    const { user } = setup(TASKS);
    await screen.findByRole('link', { name: 'Backup story' });
    await searchFor(user, ' backup ');
    expect(window.location.hash).toBe(`${TASKS}&search=backup`);
    expect(screen.getByRole('combobox', { name: 'Project', hidden: true })).toHaveValue('alpha');
    await user.click(within(await panel()).getByRole('button', { name: 'Close' }));
    expect(window.location.hash).toBe(TASKS);
  });

  test('Back after one submit closes the panel', async () => {
    const { user } = setup(TASKS);
    await screen.findByRole('link', { name: 'Backup story' });
    await searchFor(user, 'backup');
    await heading('Decisions');
    act(() => window.history.back());
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Search' })).toBeNull());
    expect(window.location.hash).toBe(TASKS);
    await waitFor(() => expect(headerButton()).toHaveFocus());
  });

  test('Back after a second submit shows the first text and its results', async () => {
    const answers: Record<string, SearchAnswer> = {
      backup: ANSWER,
      vault: { ...ANSWER, decisions: { total: 0, results: [] }, workItems: { total: 0, results: [] } },
    };
    const { api, user } = setup(TASKS, { search: (q) => answers[q] });
    await screen.findByRole('link', { name: 'Backup story' });
    await searchFor(user, 'backup');
    await results().findByRole('link', { name: 'Where do backups go?' });
    await user.clear(field());
    await user.type(field(), 'vault{Enter}');
    await waitFor(() => expect(results().queryByRole('link', { name: 'Where do backups go?' })).toBeNull());
    expect(window.location.hash).toBe(`${TASKS}&search=vault`);
    act(() => window.history.back());
    expect(await results().findByRole('link', { name: 'Where do backups go?' })).toBeInTheDocument();
    expect(field()).toHaveValue('backup');
    expect(searches(api).map((r) => r.path)).toEqual(['/api/search?q=backup', '/api/search?q=vault', '/api/search?q=backup']);
  });

  test('Back closes a panel with nothing submitted, and shows the earlier fragment', async () => {
    const { user } = setup('#/overview');
    await screen.findByRole('heading', { name: 'Overview' });
    await user.click(screen.getByRole('link', { name: 'Tasks' }));
    await screen.findByRole('heading', { name: 'Tasks' });
    await user.click(headerButton());
    await panel();
    act(() => window.history.back());
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Search' })).toBeNull());
    expect(await screen.findByRole('heading', { name: 'Overview' })).toBeInTheDocument();
  });

  test('a start on a fragment with search shows the panel with that text and its results', async () => {
    const { api } = setup(`${TASKS}&search=backup`);
    await panel();
    expect(field()).toHaveValue('backup');
    expect(await results().findByRole('link', { name: 'Where do backups go?' })).toBeInTheDocument();
    expect(searches(api)).toHaveLength(1);
    await waitFor(() => expect(field()).toHaveFocus());
  });

  test('a start with search and item: focus in the modal, one Escape removes item only, no second search, focus in the field', async () => {
    const { api, user } = setup(`${TASKS}&search=backup&item=w1`);
    const modal = await screen.findByRole('dialog', { name: 'Backup story' });
    expect(modal).toHaveFocus();
    const searchPanel = screen.getByRole('dialog', { name: 'Search', hidden: true });
    expect(searchPanel.closest('[inert]')).not.toBeNull();
    await within(searchPanel).findByRole('link', { name: 'Where do backups go?' });
    expect(modal).toHaveFocus();
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Backup story' })).toBeNull());
    expect(window.location.hash).toBe(`${TASKS}&search=backup`);
    expect(await panel()).toBeInTheDocument();
    expect(results().getByRole('link', { name: 'Where do backups go?' })).toBeInTheDocument();
    expect(searches(api)).toHaveLength(1);
    await waitFor(() => expect(field()).toHaveFocus());
  });
});

describe('REQ-04: what a result opens', () => {
  test.each([
    ['decision', 'Where do backups go?', 'd1'],
    ['work item', 'Backup story', 'w1'],
  ])('a %s opens in the modal over the panel; closing it shows the same results and gives focus back to the result', async (_kind, name, id) => {
    const { api, user } = setup(TASKS);
    await screen.findByRole('link', { name: 'Backup story' });
    await searchFor(user, 'backup');
    const d = await panel();
    const link = await within(d).findByRole('link', { name });
    expect(link).toHaveAttribute('href', `${TASKS}&search=backup&item=${id}`);
    await user.click(link);
    const modal = await screen.findByRole('dialog', { name });
    expect(modal).toHaveFocus();
    expect(window.location.hash).toBe(`${TASKS}&search=backup&item=${id}`);
    expect(d.closest('[inert]')).not.toBeNull();
    await user.click(within(modal).getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name })).toBeNull());
    expect(window.location.hash).toBe(`${TASKS}&search=backup`);
    expect(within(d).getByRole('link', { name })).toBe(link);
    await waitFor(() => expect(link).toHaveFocus());
    expect(searches(api)).toHaveLength(1);
  });

  test('Escape with the modal over the panel closes the modal only', async () => {
    const { user } = setup(TASKS);
    await screen.findByRole('link', { name: 'Backup story' });
    await searchFor(user, 'backup');
    await user.click(await within(await panel()).findByRole('link', { name: 'Backup story' }));
    await screen.findByRole('dialog', { name: 'Backup story' });
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Backup story' })).toBeNull());
    expect(await panel()).toBeInTheDocument();
    expect(window.location.hash).toBe(`${TASKS}&search=backup`);
  });

  test('a document opens in the document view, without search, and Back shows the panel with the same text', async () => {
    const { user } = setup(TASKS);
    await screen.findByRole('link', { name: 'Backup story' });
    await searchFor(user, 'backup');
    const link = await within(await panel()).findByRole('link', { name: 'library/ops/backup.md' });
    expect(link).toHaveAttribute('href', `#/documents?ref=${encodeURIComponent(RUNBOOK.ref)}`);
    await user.click(link);
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Search' })).toBeNull());
    expect(window.location.hash).toBe(`#/documents?ref=${encodeURIComponent(RUNBOOK.ref)}`);
    await screen.findByTestId('editor');
    // After a document result the focus moves nowhere (R-3).
    expect(headerButton()).not.toHaveFocus();
    act(() => window.history.back());
    await panel();
    expect(field()).toHaveValue('backup');
    expect(window.location.hash).toBe(`${TASKS}&search=backup`);
  });

  test('a click with Ctrl, Cmd or Shift leaves the panel open, and calls no preventDefault', async () => {
    const { user } = setup(TASKS);
    await screen.findByRole('link', { name: 'Backup story' });
    await searchFor(user, 'backup');
    const link = await within(await panel()).findByRole('link', { name: 'library/ops/backup.md' });
    // The browser opens such a click in a new tab; jsdom would follow it here, so the test stops it after the panel has seen it.
    const seen: boolean[] = [];
    const stop = (e: Event) => {
      seen.push(e.defaultPrevented);
      e.preventDefault();
    };
    document.addEventListener('click', stop);
    try {
      for (const mod of [{ ctrlKey: true }, { metaKey: true }, { shiftKey: true }]) fireEvent.click(link, mod);
      fireEvent.click(link, { button: 1 });
    } finally {
      document.removeEventListener('click', stop);
    }
    expect(seen).toEqual([false, false, false, false]);
    expect(await panel()).toBeInTheDocument();
    expect(window.location.hash).toBe(`${TASKS}&search=backup`);
    // A plain click afterwards is still followed.
    await user.click(link);
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Search' })).toBeNull());
  });

  test('the bundle check\'s rule: no result links to an admin page', async () => {
    const { user } = setup(TASKS);
    await screen.findByRole('link', { name: 'Backup story' });
    await searchFor(user, 'backup');
    await results().findByRole('link', { name: 'Where do backups go?' });
    for (const a of within(await panel()).getAllByRole('link')) expect(a.getAttribute('href')).toMatch(/^#\//);
  });
});

describe('REQ-07: the display', () => {
  const doc = (name: string, extra: Partial<DocumentResult> = {}): DocumentResult => ({ ref: `git/${name}`, id: null, name, documentType: null, status: null, matched: 'name', ...extra });

  test('the groups in order, each heading with its total, and the line for a cut list', async () => {
    const twenty = Array.from({ length: 20 }, (_, i) => doc(`library/notes/n${i}.md`));
    setup(`${TASKS}&search=backup`, {
      search: { decisions: { total: 1, results: [DECISION] }, workItems: { total: 0, results: [] }, documents: { total: 25, results: twenty } },
    });
    await screen.findByRole('link', { name: 'library/notes/n0.md' });
    const headings = within(await panel())
      .getAllByRole('heading', { level: 3 })
      .map((h) => h.textContent);
    expect(headings).toEqual(['Decisions 1', 'Work items 0', 'Documents 25']);
    expect(screen.getByText('Showing 20 of 25. Add a word to narrow the search.')).toBeInTheDocument();
    expect(screen.getAllByText(/^Showing/)).toHaveLength(1);
    // A group with no match shows only its heading and 0.
    const work = screen.getByRole('region', { name: 'Work items 0' });
    expect(within(work).queryByRole('list')).toBeNull();
    expect(screen.queryByText('Nothing holds all of these words.')).toBeNull();
  });

  test('when all three totals are 0 the panel says that nothing holds all of these words', async () => {
    setup(`${TASKS}&search=backup`, { search: undefined });
    expect(await screen.findByText('Nothing holds all of these words.')).toBeInTheDocument();
  });

  test('each item shows its name, type, status and project; "in the text" shows for a match in the text', async () => {
    setup(`${TASKS}&search=backup`);
    const d = await panel();
    const story = (await within(d).findByRole('link', { name: 'Backup story' })).closest('li')!;
    expect(story).toHaveTextContent('ALPHA-7');
    expect(story.querySelector('[data-field="type"]')).toHaveTextContent('story');
    expect(story.querySelector('[data-field="status"]')).toHaveTextContent('ready');
    expect(story.querySelector('[data-field="project"]')).toHaveTextContent('alpha');
    expect(within(story).getByText('in the text')).toBeInTheDocument();
    const decision = within(d).getByRole('link', { name: 'Where do backups go?' }).closest('li')!;
    expect(decision.querySelector('[data-field="status"]')).toHaveTextContent('blocked');
    expect(within(decision).queryByText('in the text')).toBeNull();
    const runbook = within(d).getByRole('link', { name: 'library/ops/backup.md' }).closest('li')!;
    expect(runbook.querySelector('[data-field="type"]')).toHaveTextContent('Runbook');
    expect(runbook.querySelector('[data-field="status"]')).toHaveTextContent('approved');
    expect(within(runbook).getByText('in the text')).toBeInTheDocument();
  });

  test('two documents named PRD.md show their whole paths, which may break anywhere', async () => {
    setup(`${TASKS}&search=prd`, {
      search: { ...ANSWER, documents: { total: 2, results: [doc('library/features/alpha/PRD.md'), doc('library/features/beta/PRD.md')] } },
    });
    const a = await screen.findByRole('link', { name: 'library/features/alpha/PRD.md' });
    const b = screen.getByRole('link', { name: 'library/features/beta/PRD.md' });
    for (const link of [a, b]) {
      expect(link).toHaveClass('[overflow-wrap:anywhere]');
      expect(link).not.toHaveClass('truncate');
    }
  });

  test('an external key and a project of 80 characters without a space may break anywhere; the status keeps its form', async () => {
    const key = 'K'.repeat(80);
    const project = 'p'.repeat(80);
    setup(`${TASKS}&search=backup`, {
      search: { ...ANSWER, workItems: { total: 1, results: [{ ...STORY, external_key: key, project }] } },
    });
    const story = (await within(await panel()).findByRole('link', { name: 'Backup story' })).closest('li')!;
    const keyField = story.querySelector('[data-field="external_key"]')!;
    expect(keyField).toHaveTextContent(key);
    expect(keyField).toHaveClass('min-w-0', '[overflow-wrap:anywhere]');
    const projectField = story.querySelector('[data-field="project"]')!;
    expect(projectField).toHaveTextContent(project);
    // The flex item that holds "Project: <project>" is what may shrink and break.
    expect(projectField.parentElement).toHaveClass('min-w-0', '[overflow-wrap:anywhere]');
    for (const short of ['status', 'type']) {
      const wrapper = story.querySelector(`[data-field="${short}"]`)!.parentElement!;
      expect(wrapper).not.toHaveClass('[overflow-wrap:anywhere]');
      expect(wrapper).not.toHaveClass('min-w-0');
    }
  });

  test('null values show nothing, and names are shown as text', async () => {
    setup(`${TASKS}&search=x`, {
      search: {
        decisions: { total: 1, results: [{ ...DECISION, external_key: null }] },
        workItems: { total: 1, results: [{ ...STORY, id: 'w9', external_key: null, display_name: '<b>bold</b>' }] },
        documents: { total: 1, results: [doc('notes.md')] },
      },
    });
    const d = await panel();
    expect(await within(d).findByRole('link', { name: '<b>bold</b>' })).toBeInTheDocument();
    expect(d.querySelector('b')).toBeNull();
    const notes = within(d).getByRole('link', { name: 'notes.md' }).closest('li')!;
    expect(notes.querySelector('[data-field="type"]')).toBeNull();
    expect(notes.querySelector('[data-field="status"]')).toBeNull();
    expect(d.querySelector('[data-field="external_key"]')).toBeNull();
    expect(d).not.toHaveTextContent(/null/);
  });

  test('the dialog is named Search, holds one labelled field, a submit button and Close, and only the results scroll', async () => {
    setup(`${TASKS}&search=backup`);
    const d = await panel();
    expect(within(d).getAllByRole('textbox')).toHaveLength(1);
    expect(within(d).getByRole('button', { name: 'Search' })).toHaveAttribute('type', 'submit');
    expect(within(d).getByRole('button', { name: 'Close' })).toBeInTheDocument();
    expect(d).toHaveClass('h-full', 'w-full', 'overflow-hidden', 'md:max-w-[760px]');
    expect(screen.getByTestId('search-results')).toHaveClass('overflow-y-auto', 'min-h-0', 'flex-1');
    // Above the view, below the modal at z-50, and outside the shell.
    expect(d.parentElement).toHaveClass('fixed', 'inset-0', 'z-40');
    expect(screen.getByRole('banner').contains(d)).toBe(false);
    expect(d.parentElement!.parentElement).toBe(screen.getByRole('banner').closest('.isolate')!.parentElement);
  });
});

describe('REQ-08: time limits and failures', () => {
  test('one group with error beside two with results: it says so and offers Try again, and no empty message shows', async () => {
    const { api, user } = setup(`${TASKS}&search=backup`, {
      search: { ...ANSWER, workItems: { error: 'The search of work items took longer than 5 seconds.' } },
    });
    const d = await panel();
    await within(d).findByRole('link', { name: 'Where do backups go?' });
    expect(within(d).getByRole('link', { name: 'library/ops/backup.md' })).toBeInTheDocument();
    const work = within(d).getByRole('region', { name: 'Work items' });
    expect(within(work).getByRole('alert')).toHaveTextContent('This part could not be searched.');
    expect(work).not.toHaveTextContent('5 seconds');
    expect(screen.queryByText('Nothing holds all of these words.')).toBeNull();
    await user.click(within(work).getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(searches(api)).toHaveLength(2));
    expect(searches(api)[1].path).toBe('/api/search?q=backup');
  });

  test('no empty message when the groups with a total have 0 and another has an error', async () => {
    setup(`${TASKS}&search=backup`, {
      search: { decisions: { error: 'x' }, workItems: { error: 'x' }, documents: { total: 0, results: [] } },
    });
    expect(await screen.findAllByText('This part could not be searched.')).toHaveLength(2);
    expect(screen.queryByText('Nothing holds all of these words.')).toBeNull();
  });

  test('while a search runs it says so, the earlier results go, and the field stays usable', async () => {
    const { api, user } = setup(`${TASKS}&search=backup`);
    await panel();
    await results().findByRole('link', { name: 'Where do backups go?' });
    const pending = later<undefined>();
    api.on(async (req) => {
      if (req.path.startsWith('/api/search')) await pending.promise;
      return undefined;
    });
    await user.clear(field());
    await user.type(field(), 'vault{Enter}');
    expect(await screen.findByRole('status')).toHaveTextContent('Searching…');
    expect(results().queryByRole('link', { name: 'Where do backups go?' })).toBeNull();
    await user.type(field(), 's');
    expect(field()).toHaveValue('vaults');
    expect(field()).not.toBeDisabled();
    pending.resolve(undefined);
    expect(await results().findByRole('link', { name: 'Where do backups go?' })).toBeInTheDocument();
    expect(screen.queryByRole('status')).toBeNull();
  });

  test('a late answer, and a late rejection, of an earlier search are dropped', async () => {
    const answers: Record<string, SearchAnswer> = {
      alpha: { ...ANSWER, workItems: { total: 0, results: [] }, documents: { total: 0, results: [] } },
      beta: { ...ANSWER, decisions: { total: 0, results: [] }, documents: { total: 0, results: [] } },
    };
    const { api, user } = setup(TASKS, { search: (q) => answers[q] ?? ANSWER });
    const first = later<undefined>();
    const third = later<undefined>();
    let n = 0;
    api.on(async (req) => {
      if (!req.path.startsWith('/api/search')) return undefined;
      n += 1;
      if (n === 1) await first.promise;
      if (n === 3) {
        await third.promise;
        throw new TypeError('Failed to fetch');
      }
      return undefined;
    });
    await screen.findByRole('link', { name: 'Backup story' });
    await searchFor(user, 'alpha');
    await user.clear(field());
    await user.type(field(), 'beta{Enter}');
    expect(await results().findByRole('link', { name: 'Backup story' })).toBeInTheDocument();
    const d = await panel();
    first.resolve(undefined);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 50));
    });
    expect(within(d).queryByRole('link', { name: 'Where do backups go?' })).toBeNull();
    expect(within(d).getByRole('link', { name: 'Backup story' })).toBeInTheDocument();
    // A third search, replaced by a fourth before it fails: its failure shows nowhere.
    await user.clear(field());
    await user.type(field(), 'gamma{Enter}');
    await user.clear(field());
    await user.type(field(), 'beta{Enter}');
    await within(d).findByRole('link', { name: 'Backup story' });
    third.resolve(undefined);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 50));
    });
    expect(within(d).queryByText(/The search failed/)).toBeNull();
    expect(within(d).getByRole('link', { name: 'Backup story' })).toBeInTheDocument();
    expect(searches(api)).toHaveLength(4);
  });

  test('12 seconds with no answer: it says so, keeps the text and offers Try again', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ['setTimeout', 'clearTimeout'] });
    const { api } = setup(`${TASKS}&search=backup`);
    const never = later<undefined>();
    let n = 0;
    api.on(async (req) => {
      if (req.path.startsWith('/api/search') && ++n === 1) await never.promise;
      return undefined;
    });
    await panel();
    await waitFor(() => expect(searches(api)).toHaveLength(1));
    await act(() => vi.advanceTimersByTimeAsync(11900));
    expect(screen.queryByText('No answer came within 12 seconds.')).toBeNull();
    expect(screen.getByRole('status')).toHaveTextContent('Searching…');
    await act(() => vi.advanceTimersByTimeAsync(200));
    expect(screen.getByRole('alert')).toHaveTextContent('No answer came within 12 seconds.');
    expect(field()).toHaveValue('backup');
    vi.useRealTimers();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await results().findByRole('link', { name: 'Where do backups go?' })).toBeInTheDocument();
    expect(searches(api)).toHaveLength(2);
    expect(screen.queryByText('No answer came within 12 seconds.')).toBeNull();
  });

  test('the 12 seconds include the body, and the timer is cleared after an answer', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ['setTimeout', 'clearTimeout'] });
    mockApi({ workItems: ITEMS, files: FILES, search: ANSWER });
    const answered = globalThis.fetch;
    let bodies = 0;
    vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).startsWith('/api/search') && ++bodies === 1) {
        // Headers arrive, and the body never ends.
        return Promise.resolve(new Response(new ReadableStream({ start() {} }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
      }
      return answered(input, init);
    });
    renderApp(`${TASKS}&search=backup`);
    await panel();
    await act(() => vi.advanceTimersByTimeAsync(12100));
    expect(screen.getByRole('alert')).toHaveTextContent('No answer came within 12 seconds.');
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await results().findByRole('link', { name: 'Where do backups go?' })).toBeInTheDocument();
    await act(() => vi.advanceTimersByTimeAsync(13000));
    expect(screen.queryByText('No answer came within 12 seconds.')).toBeNull();
    expect(results().getByRole('link', { name: 'Where do backups go?' })).toBeInTheDocument();
  });

  test.each([
    ['a request that fails', () => Promise.reject(new TypeError('Failed to fetch'))],
    ['a 500', () => Promise.resolve({ status: 500, body: { error: 'Core failed.' } })],
  ])('%s: it says so, keeps the text and offers Try again, which searches again', async (_name, fail) => {
    const { api, user } = setup(`${TASKS}&search=backup`);
    let n = 0;
    api.on((req) => (req.path.startsWith('/api/search') && ++n === 1 ? fail() : undefined));
    expect(await screen.findByRole('alert')).toHaveTextContent(/^The search failed/);
    expect(field()).toHaveValue('backup');
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await results().findByRole('link', { name: 'Where do backups go?' })).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  test("a 400 shows Core's reason beside the field and keeps the text", async () => {
    const { api, user } = setup(TASKS);
    api.on((req) => (req.path.startsWith('/api/search') ? { status: 400, body: { error: 'Search for at least 2 characters.' } } : undefined));
    await screen.findByRole('link', { name: 'Backup story' });
    await searchFor(user, 'b');
    const reason = await screen.findByRole('alert');
    expect(reason).toHaveTextContent('Search for at least 2 characters.');
    expect(field()).toHaveAttribute('aria-describedby', reason.id);
    expect(field()).toHaveValue('b');
    expect(screen.queryByRole('status')).toBeNull();
  });

  test.each([
    ['a 401', { status: 401, body: { error: 'log in', login: '/accounts/login/' } }, 'Log in to Vertair'],
    ['a 403 with enrol', { status: 403, body: { error: 'enrol', enrol: '/accounts/two-factor/setup/' } }, 'Set up your second factor'],
  ])('%s shows the gate page', async (_name, refusal, link) => {
    const { api } = setup(`${TASKS}&search=backup`);
    api.on((req) => (req.path.startsWith('/api/search') ? refusal : undefined));
    expect(await screen.findByRole('link', { name: link })).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByRole('navigation')).toBeNull();
  });

  test('a 403 with only error shows the gate page with the refusal', async () => {
    const { api } = setup(`${TASKS}&search=backup`);
    api.on((req) => (req.path.startsWith('/api/search') ? { status: 403, body: { error: 'Agents may not search.' } } : undefined));
    expect(await screen.findByRole('alert')).toHaveTextContent('Agents may not search.');
    expect(screen.getByRole('link', { name: 'Log out' })).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  test('closing the panel cancels the running request', async () => {
    const { api, user } = setup(`${TASKS}&search=backup`);
    const pending = later<undefined>();
    const signals: (AbortSignal | undefined)[] = [];
    const inner = globalThis.fetch;
    vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).startsWith('/api/search')) signals.push(init?.signal ?? undefined);
      return inner(input, init);
    });
    api.on(async (req) => {
      if (req.path.startsWith('/api/search')) await pending.promise;
      return undefined;
    });
    await panel();
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Search' })).toBeNull());
    expect(signals.length).toBeGreaterThan(0);
    expect(signals.every((s) => s?.aborted)).toBe(true);
    pending.resolve(undefined);
  });
});

describe('only before a gate and after the person is known', () => {
  test('no panel and no button while the person is not known', async () => {
    const api = mockApi();
    let release!: () => void;
    api.on((req) => (req.path === '/api/me' ? new Promise((r) => (release = () => r(undefined))) : undefined));
    renderApp(`${TASKS}&search=backup`);
    expect(await screen.findByText('Loading…')).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Search' })).toBeNull();
    release();
    await panel();
  });
});
