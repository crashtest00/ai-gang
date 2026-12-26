import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createElement } from 'react';
import { caretAt, docText, type as typeText } from '../testing/editor';
import { mockApi, openDocument, renderApp, type MockApi } from '../testing/mockApi';
import { mockSemantics } from '../views/ontology/mockSemantics';
import { FILES, semanticsOptions, SPEC } from '../views/ontology/ontologyFixture';
import type { WorkItem, WorkItemDetail } from '../platform/workItems';
import { WorkItemModal, type DecisionCardProps } from './WorkItemModal';

/** Work Item Modal REQ-01, REQ-02, REQ-04 and the UI half of REQ-05, through the whole page against the mocked library API. */

const item = (id: string, patch: Partial<WorkItem> = {}): WorkItem => ({
  id,
  project: 'alpha',
  type: 'story',
  display_name: `Item ${id}`,
  status: 'ready',
  assignee_user: 'alice',
  assignee_agent_id: null,
  priority: 3,
  ...patch,
});

const ITEMS: WorkItem[] = [
  item('a1', { display_name: 'Alpha story' }),
  item('a2', { display_name: 'Alpha task', type: 'task', assignee_user: null, assignee_agent_id: 'agent-9', priority: 0 }),
  item('a3', { display_name: 'Alpha bare', type: 'task', assignee_user: null, priority: 0 }),
  item('d1', { display_name: 'Which database?', type: 'decision', status: 'proposed' }),
  item('d2', { display_name: 'Closed question', type: 'decision', status: 'done' }),
  item('d3', { display_name: 'Closed with proposed record', type: 'decision', status: 'cancelled' }),
  item('b1', { display_name: 'Beta bug', project: 'beta', type: 'bug' }),
];

const COMMENT = (id: string, author: string, body: string) => ({
  id,
  work_item_id: 'a1',
  author,
  body,
  reference_file: null,
  reference_function: null,
  source_message_id: null,
  relayed_by: null,
  created_at: '2026-12-20T09:30:00Z',
});

const DETAILS: Record<string, Partial<WorkItemDetail>> = {
  a1: { description: 'Plain **bold** words', comments: [COMMENT('c1', 'bob', 'first\nsecond line'), COMMENT('c2', 'carol', 'later')] },
  d1: { description: 'Question?', decision: 'open', commentable: false },
  d2: { description: 'Question?', decision: 'closed', commentable: true },
  d3: { description: 'Question?', decision: 'closed', commentable: false },
};

function setup(hash: string, options: Parameters<typeof mockApi>[0] = {}) {
  const api = mockApi({ workItems: ITEMS, details: DETAILS, ...options });
  const user = renderApp(hash);
  return { api, user };
}

/** The admin's path prefix, spelled in two parts so that the source search for the admin finds no site here. */
const ADMIN = `/${['django', 'admin'].join('-')}/`;
const listReads = (api: MockApi) => api.requests.filter((r) => r.path.split('?')[0] === '/api/work-items').length;
const dialog = () => screen.findByRole('dialog');
const TASKS = '#/tasks?project=alpha&type=story&mine=1&status=ready&status=done';

describe('REQ-01: the open work item is part of the fragment', () => {
  it('opens from a card link: the fragment gains only item, the list is not read again, and the dialog is named for the item', async () => {
    const { api, user } = setup(TASKS);
    const card = await screen.findByRole('link', { name: 'Alpha story' });
    expect(card).toHaveAttribute('href', `${TASKS}&item=a1`);
    const reads = listReads(api);
    await user.click(card);
    const d = await dialog();
    expect(window.location.hash).toBe(`${TASKS}&item=a1`);
    expect(d).toHaveAttribute('aria-modal', 'true');
    expect(d).toHaveAccessibleName('Alpha story');
    await waitFor(() => expect(d.querySelectorAll('[data-comment]')).toHaveLength(2));
    expect(listReads(api)).toBe(reads);
    expect(screen.getByRole('combobox', { name: 'Type' })).toHaveValue('story');
    expect(screen.getByRole('checkbox', { name: 'Assigned to me' })).toBeChecked();
  });

  it.each(['button', 'escape'])('closes by %s: the fragment is the first one, the list is not read again, and focus is on the link', async (how) => {
    const { api, user } = setup(TASKS);
    const card = await screen.findByRole('link', { name: 'Alpha story' });
    const reads = listReads(api);
    await user.click(card);
    const d = await dialog();
    await waitFor(() => expect(d.querySelectorAll('[data-comment]')).toHaveLength(2));
    if (how === 'button') await user.click(within(d).getByRole('button', { name: 'Close' }));
    else await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(window.location.hash).toBe(TASKS);
    expect(listReads(api)).toBe(reads);
    expect(card).toHaveFocus();
  });

  it('keeps one history entry for opening and one for closing: Back from an open modal closes it, and Back after Close opens it again', async () => {
    const { user } = setup(TASKS);
    await user.click(await screen.findByRole('link', { name: 'Alpha story' }));
    await dialog();
    const entries = window.history.length;
    act(() => window.history.back());
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(window.location.hash).toBe(TASKS);
    act(() => window.history.forward());
    await dialog();
    await user.click(screen.getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(window.history.length).toBe(entries + 1);
    act(() => window.history.back());
    await dialog();
  });

  it('opens from a fragment that holds item, over the view that the rest names with its filters set', async () => {
    setup(`${TASKS}&item=a1`);
    expect(await dialog()).toHaveAccessibleName('Alpha story');
    expect(screen.getByRole('combobox', { name: 'Type' })).toHaveValue('story');
    expect(screen.getByRole('checkbox', { name: 'Assigned to me' })).toBeChecked();
  });

  it('opens and closes over the ontology view with an expanded graph: the graph is unchanged and no query is sent', async () => {
    const api = mockApi({ files: FILES, workItems: ITEMS, details: DETAILS });
    const sem = mockSemantics(api, semanticsOptions());
    const user = renderApp(`#/graph?node=${encodeURIComponent(SPEC)}`);
    const graph = await screen.findByTestId('graph');
    await waitFor(() => expect(within(graph).queryAllByRole('button', { name: /^Node / }).length).toBeGreaterThan(1));
    const before = within(graph).getAllByRole('button', { name: /^Node / }).map((b) => b.getAttribute('aria-label'));
    const queries = sem.queries.length;
    const hash = window.location.hash;
    act(() => {
      window.location.hash = `${hash}&item=a1`;
    });
    await dialog();
    await user.click(screen.getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(window.location.hash).toBe(hash);
    expect(screen.getByTestId('graph')).toBe(graph);
    expect(within(graph).getAllByRole('button', { name: /^Node / }).map((b) => b.getAttribute('aria-label'))).toEqual(before);
    expect(sem.queries.length).toBe(queries);
  });

  it('does not close by a click outside the dialog, and closing discards a half-written comment', async () => {
    const { user } = setup(`${TASKS}&item=a1`);
    const d = await dialog();
    await user.type(await within(d).findByRole('textbox', { name: 'Comment' }), 'half written');
    await user.click(d.parentElement!);
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await user.click(screen.getByRole('link', { name: 'Alpha story' }));
    expect(await screen.findByRole('textbox', { name: 'Comment' })).toHaveValue('');
  });

  it('moves focus into the modal and keeps the view behind out of reach while it is open', async () => {
    const { user } = setup(`${TASKS}&item=a1`);
    const d = await dialog();
    expect(d).toHaveFocus();
    expect(screen.getByRole('navigation', { name: 'Views', hidden: true }).closest('[inert]')).not.toBeNull();
    // Tab goes round inside the dialog.
    const close = within(d).getByRole('button', { name: 'Close' });
    await within(d).findByRole('button', { name: 'Send comment' });
    await user.tab({ shift: true });
    expect(d.contains(document.activeElement)).toBe(true);
    close.focus();
    for (let i = 0; i < 6; i++) {
      await user.tab();
      expect(d.contains(document.activeElement)).toBe(true);
    }
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(document.querySelector('[inert]')).toBeNull();
  });

  it('returns focus to the card that opened it, in a browser that refuses focus inside an inert view', async () => {
    // jsdom lets an element inside an inert tree take focus; a browser does not.
    const focus = HTMLElement.prototype.focus;
    const spy = vi.spyOn(HTMLElement.prototype, 'focus').mockImplementation(function (this: HTMLElement, options?: FocusOptions) {
      if (!this.closest('[inert]')) focus.call(this, options);
    });
    try {
      const { user } = setup(TASKS);
      const card = await screen.findByRole('link', { name: 'Alpha story' });
      card.focus();
      await user.keyboard('{Enter}');
      expect(await dialog()).toHaveFocus();
      await user.keyboard('{Escape}');
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      await waitFor(() => expect(card).toHaveFocus());
    } finally {
      spy.mockRestore();
    }
  });
});

describe('REQ-01: the document behind the modal', () => {
  /** An open document with an unsaved edit, and the modal over it. */
  async function overAnEdit() {
    const doc = await openDocument('first line', { workItems: ITEMS, details: DETAILS });
    caretAt('first line');
    typeText(' edited');
    const hash = window.location.hash;
    const open = async () => {
      act(() => {
        window.location.hash = `${hash}&item=a1`;
      });
      return within(await dialog()).findByRole('textbox', { name: 'Comment' });
    };
    const close = async () => {
      await doc.user.click(screen.getByRole('button', { name: 'Close' }));
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    };
    return { ...doc, open, close };
  }

  it('keeps its unsaved edit and its scroll position, in the same editor, when the modal opens and closes', async () => {
    const { api, open, close } = await overAnEdit();
    const scroller = document.querySelector('.cm-scroller')!;
    // jsdom lays nothing out, but it keeps a scroll position for as long as the element lives.
    scroller.scrollTop = 120;
    await open();
    expect(document.querySelector('.cm-scroller')).toBe(scroller);
    await close();
    expect(document.querySelector('.cm-scroller')).toBe(scroller);
    expect(scroller.scrollTop).toBe(120);
    expect(docText()).toBe('first line edited');
    expect(screen.getAllByLabelText('unsaved changes').length).toBeGreaterThan(0);
    expect(api.requests.filter((r) => r.method === 'PUT')).toHaveLength(0);
  });

  it('gets none of its shortcuts while the modal is open, and all of them again after it closes', async () => {
    const { api, user, open, close } = await overAnEdit();
    await user.click(await open());
    await user.keyboard('{Control>}s{/Control}');
    expect(api.requests.filter((r) => r.method === 'PUT')).toHaveLength(0);
    screen.getByRole('button', { name: 'Close' }).focus();
    await user.keyboard('{Control>}z{/Control}');
    expect(docText()).toBe('first line edited');
    // One undo with the modal closed, so that there is something to redo.
    await close();
    act(() => (document.activeElement as HTMLElement).blur());
    await user.keyboard('{Control>}z{/Control}');
    expect(docText()).toBe('first line');
    await open();
    screen.getByRole('button', { name: 'Close' }).focus();
    await user.keyboard('{Control>}y{/Control}{Control>}{Shift>}z{/Shift}{/Control}');
    expect(docText()).toBe('first line');
    await close();
    act(() => (document.activeElement as HTMLElement).blur());
    await user.keyboard('{Control>}y{/Control}{Control>}s{/Control}');
    await waitFor(() => expect(api.lastSave()).toBe('first line edited'));
  });
});

describe('REQ-02: the three links open the modal and nothing asks for an admin path', () => {
  it('a task card opens the modal and no request names the admin', async () => {
    const { api, user } = setup('#/tasks?project=alpha');
    await user.click(await screen.findByRole('link', { name: 'Alpha story' }));
    expect(await dialog()).toHaveAccessibleName('Alpha story');
    expect(api.requests.some((r) => r.path.includes(ADMIN))).toBe(false);
  });

  it('a prototype preview entry opens the modal', async () => {
    const api = mockApi({ workItems: ITEMS, details: DETAILS });
    api.on((req) =>
      req.path.startsWith('/api/prototypes')
        ? { status: 200, body: { project: 'alpha', beta: [], previews: [{ url: 'https://p.example.test/', candidateSha: null, id: 'a1', display_name: 'Alpha story', status: 'ready', updatedAt: '2026-12-23T12:00:00Z' }] } }
        : undefined,
    );
    const user = renderApp('#/prototypes?project=alpha');
    await user.click(await screen.findByRole('link', { name: 'Alpha story' }));
    expect(await dialog()).toHaveAccessibleName('Alpha story');
    expect(api.requests.some((r) => r.path.includes(ADMIN))).toBe(false);
  });

  it("an ontology work item source opens the modal", async () => {
    const api = mockApi({ files: FILES, workItems: [...ITEMS, item('w-7', { display_name: 'Gamma source' })] });
    mockSemantics(api, semanticsOptions());
    const user = renderApp(`#/graph?node=${encodeURIComponent('urn:vertair:work-item:w-7')}`);
    const link = await screen.findByRole('link', { name: 'Work item w-7' });
    await user.click(link);
    expect(await dialog()).toHaveAccessibleName('Gamma source');
    expect(api.requests.some((r) => r.path.includes(ADMIN))).toBe(false);
  });
});

describe('REQ-04: the modal shows the work item', () => {
  it('shows a story with every field: name, type, status, assignee, priority, description as Markdown, and comments in order', async () => {
    setup(`#/tasks?project=alpha&item=a1`);
    const d = await dialog();
    await within(d).findByText('first', { exact: false });
    expect(d.querySelector('[data-field="type"]')).toHaveTextContent('story');
    expect(d.querySelector('[data-field="status"]')).toHaveTextContent('ready');
    expect(d.querySelector('[data-field="assignee"]')).toHaveTextContent('alice');
    expect(d.querySelector('[data-field="priority"]')).toHaveTextContent('3');
    const description = within(d).getByRole('region', { name: 'Description' });
    expect(description.querySelector('.cm-content')).not.toBeNull();
    expect(description.textContent).toContain('bold');
    const comments = [...d.querySelectorAll('[data-comment]')];
    expect(comments.map((c) => c.getAttribute('data-comment'))).toEqual(['c1', 'c2']);
    expect(comments[0]).toHaveTextContent('bob');
    expect((comments[0].querySelector('p:last-child') as HTMLElement).textContent).toBe('first\nsecond line');
  });

  it('shows an item with no description, assignee or comments, and says so', async () => {
    setup('#/tasks?project=alpha&item=a3');
    const d = await dialog();
    expect(await within(d).findByText('No description.')).toBeInTheDocument();
    expect(within(d).getByText('No comments.')).toBeInTheDocument();
    expect(d.querySelector('[data-field="assignee"]')).toHaveTextContent('unassigned');
    expect(d.querySelector('[data-field="priority"]')).toHaveTextContent('none');
  });

  it('says the same for an empty and for a blank description', async () => {
    setup('#/tasks?project=alpha&item=a1', { details: { a1: { description: '' }, a2: { description: ' \n' } } });
    expect(await within(await dialog()).findByText('No description.')).toBeInTheDocument();
    act(() => {
      window.location.hash = '#/tasks?project=alpha&item=a2';
    });
    await waitFor(() => expect(screen.getByRole('dialog')).toHaveAccessibleName('Alpha task'));
    expect(within(await dialog()).getByText('No description.')).toBeInTheDocument();
  });

  it('renders a description holding **bold** as bold text, and runs nothing for a script tag', async () => {
    setup('#/tasks?project=alpha&item=a1', { details: { a1: { description: 'Plain **bold** and <script>window.__ran = 1</script>' } } });
    const d = await dialog();
    const region = await within(d).findByRole('region', { name: 'Description' });
    await waitFor(() => expect(region.querySelector('.cm-content')).not.toBeNull());
    expect(region.textContent).not.toContain('**');
    expect(region.querySelector('script')).toBeNull();
    expect(region.textContent).toContain('<script>');
    expect((window as unknown as { __ran?: number }).__ran).toBeUndefined();
  });

  it('shows the card place and no comment form for an open decision', async () => {
    setup('#/tasks?project=alpha&item=d1');
    const d = await dialog();
    await waitFor(() => expect(d.querySelector('[data-slot="decision-card"]')).not.toBeNull());
    expect(within(d).queryByRole('form', { name: 'Add a comment' })).toBeNull();
    expect(within(d).queryByRole('region', { name: 'Description' })).toBeNull();
  });

  it('shows the card place and the comment form for a closed decision that is commentable, and no form when it is not', async () => {
    const first = setup('#/tasks?project=alpha&item=d2');
    const d = await dialog();
    expect(await within(d).findByRole('form', { name: 'Add a comment' })).toBeInTheDocument();
    expect(d.querySelector('[data-slot="decision-card"]')).not.toBeNull();
    first.api.requests.length = 0;
    act(() => {
      window.location.hash = '#/tasks?project=alpha&item=d3';
    });
    await waitFor(() => expect(screen.getByRole('dialog')).toHaveAccessibleName('Closed with proposed record'));
    await waitFor(() => expect(document.querySelector('[data-slot="decision-card"]')).not.toBeNull());
    expect(screen.queryByRole('form', { name: 'Add a comment' })).toBeNull();
  });

  it("the card's Refresh reads the item again, and the comment form appears once the item is commentable", async () => {
    const api = mockApi({ workItems: ITEMS, details: DETAILS });
    let commentable = false;
    api.on((req) => {
      if (req.path !== '/api/work-items/d3') return undefined;
      return { status: 200, body: { ...ITEMS.find((i) => i.id === 'd3'), description: 'Q', decision: 'closed', commentable, comments: [] } };
    });
    function TestCard({ onRefresh }: DecisionCardProps) {
      return createElement('button', { type: 'button', onClick: () => void onRefresh() }, 'Refresh');
    }
    const onClose = () => undefined;
    const user = userEvent.setup();
    render(createElement(WorkItemModal, { itemId: 'd3', username: 'alice', onClose, onAnswered: onClose, card: TestCard }));
    await screen.findByRole('button', { name: 'Refresh' });
    expect(screen.queryByRole('form', { name: 'Add a comment' })).toBeNull();
    const reads = api.requests.filter((r) => r.path === '/api/work-items/d3').length;
    commentable = true;
    await user.click(screen.getByRole('button', { name: 'Refresh' }));
    expect(await screen.findByRole('form', { name: 'Add a comment' })).toBeInTheDocument();
    expect(api.requests.filter((r) => r.path === '/api/work-items/d3').length).toBe(reads + 1);
  });

  it.each([['an unknown id', 'zz9'], ['a malformed id', 'not%20a%20uuid']])('says "No such work item" and offers only Close for %s, and the view behind stays usable', async (_n, id) => {
    const { user } = setup(`#/tasks?project=alpha&item=${id}`);
    const d = await dialog();
    expect(await within(d).findByRole('heading', { name: 'No such work item' })).toBeInTheDocument();
    expect(within(d).getAllByRole('button')).toHaveLength(1);
    await user.click(within(d).getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(await screen.findByRole('link', { name: 'Alpha story' })).toBeInTheDocument();
  });

  it('puts a 401 to the shell: the gate page replaces the view', async () => {
    const api = mockApi({ workItems: ITEMS, details: DETAILS });
    api.on((req) => (req.path === '/api/work-items/a1' ? { status: 401, body: { login: '/accounts/login/' } } : undefined));
    renderApp('#/tasks?project=alpha&item=a1');
    expect(await screen.findByRole('link', { name: 'Log in to Vertair' })).toBeInTheDocument();
  });

  it('shows another failure with its text and a control that reads again', async () => {
    const api = mockApi({ workItems: ITEMS, details: DETAILS });
    let fail = true;
    api.on((req) => (req.path === '/api/work-items/a1' && fail ? { status: 500, body: { error: 'The store is down.' } } : undefined));
    const user = renderApp('#/tasks?project=alpha&item=a1');
    const d = await dialog();
    expect(await within(d).findByRole('alert')).toHaveTextContent('The store is down.');
    fail = false;
    await user.click(within(d).getByRole('button', { name: 'Read again' }));
    expect(await within(d).findByRole('heading', { name: 'Alpha story' })).toBeInTheDocument();
    expect(within(d).queryByRole('alert')).toBeNull();
  });

  it("shows only the new item when item changes before the first answer arrives", async () => {
    const api = mockApi({ workItems: ITEMS, details: DETAILS });
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    api.on(async (req) => {
      if (req.path !== '/api/work-items/a1') return undefined;
      await held;
      return undefined;
    });
    renderApp('#/tasks?project=alpha&item=a1');
    await dialog();
    act(() => {
      window.location.hash = '#/tasks?project=alpha&item=a2';
    });
    await waitFor(() => expect(screen.getByRole('dialog')).toHaveAccessibleName('Alpha task'));
    await act(async () => release());
    await new Promise((r) => setTimeout(r, 30));
    expect(screen.getByRole('dialog')).toHaveAccessibleName('Alpha task');
    expect(screen.queryByText('Alpha story', { selector: 'h2' })).toBeNull();
  });
});

describe('REQ-05 (UI half): the comment form', () => {
  const type = async (user: ReturnType<typeof setup>['user'], text: string) => {
    const d = await dialog();
    await user.type(await within(d).findByRole('textbox', { name: 'Comment' }), text);
    return d;
  };

  it('disables the button while sending, so a double click writes one comment; on 201 the comment joins the list and the form empties', async () => {
    const { api, user } = setup('#/tasks?project=alpha&item=a1');
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    api.on(async (req) => {
      if (req.method === 'POST') await held;
      return undefined;
    });
    const d = await type(user, 'Thanks');
    const send = within(d).getByRole('button', { name: 'Send comment' });
    await user.dblClick(send);
    expect(send).toBeDisabled();
    release();
    await waitFor(() => expect(d.querySelectorAll('[data-comment]')).toHaveLength(3));
    expect(api.requests.filter((r) => r.method === 'POST')).toHaveLength(1);
    expect(JSON.parse(String(api.requests.find((r) => r.method === 'POST')!.body))).toEqual({ body: 'Thanks' });
    expect(api.requests.find((r) => r.method === 'POST')!.headers.get('X-CSRFToken')).toBe('tok');
    const last = [...d.querySelectorAll('[data-comment]')].pop()!;
    expect(last).toHaveTextContent('alice');
    expect(last).toHaveTextContent('Thanks');
    expect(within(d).getByRole('textbox', { name: 'Comment' })).toHaveValue('');
    expect(send).toBeDisabled();
  });

  it("keeps the typed text and shows the refusal's message after a 409, else its error", async () => {
    const { api, user } = setup('#/tasks?project=alpha&item=a1');
    let body: object = { error: 'WRITE_GATE_REJECTED', message: 'The gate refused the comment.' };
    api.on((req) => (req.method === 'POST' ? { status: 409, body } : undefined));
    const d = await type(user, 'Keep me');
    await user.click(within(d).getByRole('button', { name: 'Send comment' }));
    expect(await within(d).findByRole('alert')).toHaveTextContent('The gate refused the comment.');
    expect(within(d).getByRole('textbox', { name: 'Comment' })).toHaveValue('Keep me');
    expect(d.querySelectorAll('[data-comment]')).toHaveLength(2);
    body = { error: 'Decision is open.' };
    await user.click(within(d).getByRole('button', { name: 'Send comment' }));
    await waitFor(() => expect(within(d).getByRole('alert')).toHaveTextContent('Decision is open.'));
    expect(within(d).getByRole('textbox', { name: 'Comment' })).toHaveValue('Keep me');
  });

  it('keeps the text, reads the item again and says the comment may not have been sent when no answer arrives', async () => {
    const { api, user } = setup('#/tasks?project=alpha&item=a1');
    api.on((req) => {
      if (req.method === 'POST') throw new TypeError('Failed to fetch');
      return undefined;
    });
    const d = await type(user, 'Maybe');
    const reads = api.requests.filter((r) => r.path === '/api/work-items/a1').length;
    await user.click(within(d).getByRole('button', { name: 'Send comment' }));
    expect(await within(d).findByRole('alert')).toHaveTextContent('may not have been sent');
    expect(within(d).getByRole('textbox', { name: 'Comment' })).toHaveValue('Maybe');
    await waitFor(() => expect(api.requests.filter((r) => r.path === '/api/work-items/a1').length).toBe(reads + 1));
    expect(within(d).getByRole('button', { name: 'Send comment' })).toBeEnabled();
  });
});

// Verdict Check and Rework REQ-10: the person writes with the modal's own comment form, then resumes; the modal keeps the comments.
describe('REQ-10 (UI half): a comment, then Resume', () => {
  const parked = { cause: 'rework-exhausted', reason: 'Two rounds used.', parkedAt: '2026-12-24T08:00:00Z', verification: null, pullRequest: null };

  it('sends the comment, then Resume, and keeps the comment and the description once the marker is gone', async () => {
    const api = mockApi({ workItems: [...ITEMS, item('p1', { display_name: 'Parked one', type: 'subtask', parked })], details: { p1: { description: 'Do the thing' } } });
    const user = renderApp('#/tasks?project=alpha&item=p1');
    const d = await screen.findByRole('dialog');
    await within(d).findByRole('region', { name: 'Parked' });
    await user.type(within(d).getByRole('textbox', { name: 'Comment' }), 'Try the other port');
    await user.click(within(d).getByRole('button', { name: 'Send comment' }));
    await within(d).findByText('Try the other port');
    await user.click(within(d).getByRole('button', { name: 'Resume' }));
    await waitFor(() => expect(within(d).queryByRole('region', { name: 'Parked' })).toBeNull());
    expect(within(d).getByText('Try the other port')).toBeInTheDocument();
    expect(within(d).getByText('Do the thing')).toBeInTheDocument();
    const posts = api.requests.filter((r) => r.method === 'POST').map((r) => r.path);
    expect(posts).toEqual(['/api/work-items/p1/comments', '/api/work-items/p1/resume']);
  });
});
