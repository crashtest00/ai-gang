import { act, fireEvent, screen, within } from '@testing-library/react';
import { vi } from 'vitest';
import { mockApi, openDocument, renderApp } from '../testing/mockApi';
import { selectText, docText, caretAt, type as typeText } from '../testing/editor';
import { parseCommentThreads } from '../comment-threads';
import type { DocumentStatus } from '../platform/library';

// The overview's activity read (Delivery Monitoring REQ-08) answers no rows here.
vi.mock('../platform/activity', async (actual) => ({ ...(await actual<typeof import('../platform/activity')>()), readActivity: () => Promise.resolve([]) }));

vi.setConfig({ testTimeout: 30000 });

const enc = (s: string) => new TextEncoder().encode(s);
const status = (s: Partial<DocumentStatus> = {}): DocumentStatus => ({ id: 'd1', documentType: 'PRD', status: 'Draft', statusHistory: [], contentHint: null, ...s });
const REF = 'git/library/docs/a.md';

describe('the tree (REQ-09)', () => {
  const files = {
    'git/library/strategy/plan.md': 'Plan\n',
    'git/library/strategy/sub/deep.md': 'Deep\n',
    'git/library/docs/guide.md': { bytes: enc('Guide\n'), id: 'g1', status: status({ id: 'g1', status: 'WIP' }) },
  };

  test('opens on strategy/ expanded and selected; the other folders and Other documents are one click away', async () => {
    mockApi({ files, artifacts: [{ id: '0f0e0d0c-0000-4000-8000-000000000001', originalFilename: 'scan.pdf', bytes: new Uint8Array([0xff, 0xfe, 0x00, 0x81]) }] });
    const user = renderApp('#/documents');
    const tree = await screen.findByRole('navigation', { name: 'Documents' });
    const strategy = within(tree).getByRole('button', { name: 'strategy/' });
    expect(strategy).toHaveAttribute('aria-expanded', 'true');
    expect(strategy).toHaveAttribute('aria-current', 'true');
    expect(within(tree).getByRole('button', { name: /plan\.md/ })).toBeInTheDocument();
    const docs = within(tree).getByRole('button', { name: 'docs/' });
    expect(docs).toHaveAttribute('aria-expanded', 'false');
    await user.click(docs);
    expect(within(tree).getByRole('button', { name: /guide\.md/ })).toBeInTheDocument();
    const others = within(tree).getByRole('button', { name: 'Other documents' });
    expect(others).toHaveAttribute('aria-expanded', 'false');
    await user.click(others);
    expect(within(tree).getByRole('button', { name: 'scan.pdf' })).toBeInTheDocument();
  });

  test("a registered document shows its recorded status from the listing; an unregistered one shows none", async () => {
    mockApi({ files });
    const user = renderApp('#/documents');
    const tree = await screen.findByRole('navigation', { name: 'Documents' });
    await user.click(within(tree).getByRole('button', { name: 'docs/' }));
    expect(within(tree).getByRole('button', { name: /guide\.md/ }).querySelector('[data-status]')).toHaveTextContent('WIP');
    expect(within(tree).getByRole('button', { name: /plan\.md/ }).querySelector('[data-status]')).toBeNull();
  });

  test('opening an artifact from Other documents shows its bytes: text in the editor, other bytes as a download', async () => {
    mockApi({
      files,
      artifacts: [
        { id: '0f0e0d0c-0000-4000-8000-000000000001', originalFilename: 'notes.md', bytes: enc('Uploaded notes\n') },
        { id: '0f0e0d0c-0000-4000-8000-000000000002', originalFilename: 'scan.pdf', bytes: new Uint8Array([0xff, 0xfe, 0x00, 0x81]) },
      ],
    });
    const user = renderApp('#/documents');
    const tree = await screen.findByRole('navigation', { name: 'Documents' });
    await user.click(within(tree).getByRole('button', { name: 'Other documents' }));
    await user.click(within(tree).getByRole('button', { name: 'notes.md' }));
    await screen.findByTestId('editor');
    expect(docText()).toBe('Uploaded notes\n');
    expect(window.location.hash).toBe('#/documents?ref=0f0e0d0c-0000-4000-8000-000000000001');
    await user.click(within(tree).getByRole('button', { name: 'scan.pdf' }));
    expect(await screen.findByText(/scan\.pdf is not UTF-8 text \(4 bytes\)/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Download it' })).toBeInTheDocument();
    expect(screen.queryByTestId('editor')).toBeNull();
  });

  test('the left panel keeps a place for the Chat panel below the tree', async () => {
    mockApi({ files });
    renderApp('#/documents');
    const panel = await screen.findByRole('complementary', { name: 'Library' });
    expect(within(panel).getByRole('navigation', { name: 'Documents' })).toBeInTheDocument();
  });
});

describe('status (REQ-10, REQ-11)', () => {
  const registered = (s: Partial<DocumentStatus> = {}) => ({ [REF]: { bytes: enc('Body\n'), id: 'd1', status: status(s) } });

  test('shows the recorded status, offers the three a person sets, and sets one with the person as actor', async () => {
    const { user, api } = await openDocument('', { username: 'alice', files: registered() });
    const panel = screen.getByRole('region', { name: 'Document status' });
    expect(within(panel).getByText('Draft', { selector: '[data-field="status"]' })).toBeInTheDocument();
    const choices = within(panel).getAllByRole('option').map((o) => o.textContent);
    expect(choices).toEqual(['Draft', 'WIP', 'Ready for Audit']);
    await user.selectOptions(within(panel).getByRole('combobox'), 'WIP');
    await user.click(within(panel).getByRole('button', { name: 'Set status' }));
    await vi.waitFor(() => expect(panel.querySelector('[data-field="status"]')).toHaveTextContent('WIP'));
    expect(api.statusSets).toEqual([{ id: 'd1', status: 'WIP' }]);
    const post = api.requests.find((r) => r.method === 'POST')!;
    expect(post.path).toBe('/api/documents/d1/status');
    expect(post.headers.get('X-CSRFToken')).toBe('tok');
    await user.click(within(panel).getByRole('button', { name: 'History' }));
    expect(within(panel).getByRole('list', { name: 'Status history' })).toHaveTextContent('WIP — by alice');
    expect(within(panel).getByRole('list', { name: 'Status history' })).toHaveTextContent('previously Draft');
    // The tree shows what the listing says after the set.
    await vi.waitFor(() => expect(screen.getByRole('button', { name: /a\.md/ }).querySelector('[data-status]')).toHaveTextContent('WIP'));
  });

  test("Core's refusal is shown and the status stays as it was", async () => {
    const { user, api } = await openDocument('', { files: registered({ status: null, documentType: 'Build Brief' }) });
    api.on((req) =>
      req.method === 'POST' ? { status: 400, body: { error: 'not-a-specification', message: 'A Build Brief has no status a person sets.' } } : undefined,
    );
    const panel = screen.getByRole('region', { name: 'Document status' });
    await user.click(within(panel).getByRole('button', { name: 'Set status' }));
    expect(await within(panel).findByRole('alert')).toHaveTextContent('A Build Brief has no status a person sets.');
    expect(panel.querySelector('[data-field="status"]')).toHaveTextContent('No status');
  });

  test('saving the file never changes the status', async () => {
    const { save, api } = await openDocument('', { files: registered({ status: 'Ready for Audit' }) });
    caretAt('Body');
    typeText('!');
    await save();
    expect(api.requests.filter((r) => r.method === 'POST')).toHaveLength(0);
    expect(screen.getByRole('region', { name: 'Document status' }).querySelector('[data-field="status"]')).toHaveTextContent('Ready for Audit');
  });

  test('a hint that differs shows its message beside the status, and nothing is set because of it', async () => {
    const hint = { available: true as const, suggestedStatus: 'Draft', message: 'Draft suggested: section Goals is empty', reasons: [{ kind: 'section-empty', section: 'Goals' }] };
    const { api } = await openDocument('', { files: registered({ status: 'Ready for Audit', contentHint: hint }) });
    const shown = screen.getByRole('status');
    expect(shown).toHaveAttribute('data-hint');
    expect(shown).toHaveTextContent('Draft suggested: section Goals is empty');
    expect(api.requests.filter((r) => r.method === 'POST')).toHaveLength(0);
  });

  test('a null hint shows no suggestion', async () => {
    await openDocument('', { files: registered({ status: 'WIP', contentHint: null }) });
    expect(document.querySelector('[data-hint]')).toBeNull();
  });

  test('an unavailable suggestion is said so', async () => {
    await openDocument('', { files: registered({ status: 'Draft', contentHint: { available: false, reason: 'the content suggestion is unavailable: memory is down' } }) });
    expect(document.querySelector('[data-hint]')).toHaveTextContent('The content suggestion is unavailable: memory is down');
  });

  test('a hint shows only for Draft, WIP and Ready for Audit', async () => {
    const hint = { available: true as const, suggestedStatus: 'WIP', message: 'WIP suggested: something', reasons: [] };
    await openDocument('', { files: registered({ status: 'Audited', contentHint: hint }) });
    expect(document.querySelector('[data-hint]')).toBeNull();
  });

  test('a failed status read leaves no earlier hint on screen', async () => {
    const hint = { available: true as const, suggestedStatus: 'Draft', message: 'Draft suggested: section Goals is empty', reasons: [] };
    const { user, api } = await openDocument('', { files: registered({ status: 'WIP', contentHint: hint }) });
    expect(document.querySelector('[data-hint]')).toHaveTextContent('Draft suggested');
    api.on((req) => (req.method === 'GET' && req.path.endsWith('/status') ? { status: 503, body: { error: 'memory is down' } } : undefined));
    const panel = screen.getByRole('region', { name: 'Document status' });
    await user.click(within(panel).getByRole('button', { name: 'Set status' }));
    await vi.waitFor(() => expect(document.querySelector('[data-hint]')).toBeNull());
    expect(screen.getAllByRole('alert').some((a) => a.textContent?.includes('memory is down'))).toBe(true);
  });

  test('an unregistered document offers no status control', async () => {
    await openDocument('Plain\n');
    expect(screen.queryByRole('region', { name: 'Document status' })).toBeNull();
  });
});

describe('merge to main (REQ-12)', () => {
  const panel = () => screen.getByRole('region', { name: 'Merge to main' });
  const count = () => panel().querySelector('[data-field="unmerged"]')!.textContent;

  test('save raises the count without merging; Merge brings it to 0', async () => {
    const { user, save, api } = await openDocument('Text\n');
    expect(count()).toBe('0');
    caretAt('Text');
    typeText('!');
    await save();
    await vi.waitFor(() => expect(count()).toBe('1'));
    expect(api.requests.some((r) => r.path === '/api/merge')).toBe(false);
    await user.click(within(panel()).getByRole('button', { name: 'Merge library to main' }));
    await vi.waitFor(() => expect(count()).toBe('0'));
    expect(within(panel()).getByRole('status')).toHaveTextContent('Merged to main.');
    const merge = api.requests.find((r) => r.path === '/api/merge')!;
    expect(JSON.parse(String(merge.body))).toEqual({ repo: 'library' });
    expect(merge.headers.get('X-CSRFToken')).toBe('tok');
  });

  test('a 409 with paths shows the error and lists them', async () => {
    const { user, api } = await openDocument('Text\n', { unmerged: { library: 2 } });
    api.on((req) => (req.path === '/api/merge' ? { status: 409, body: { error: 'the merge conflicts', paths: ['strategy/a.md', 'strategy/b.md'] } } : undefined));
    await user.click(within(panel()).getByRole('button', { name: 'Merge library to main' }));
    const alert = await within(panel()).findByRole('alert');
    expect(alert).toHaveTextContent('the merge conflicts');
    expect(within(alert).getByRole('list', { name: 'Conflicting paths' })).toHaveTextContent('strategy/a.mdstrategy/b.md');
    expect(count()).toBe('2');
  });

  test("a 409 from git's own refusal, with no paths, shows the error alone", async () => {
    const { user, api } = await openDocument('Text\n', { unmerged: { library: 1 } });
    api.on((req) => (req.path === '/api/merge' ? { status: 409, body: { error: 'git refused: the working tree is busy' } } : undefined));
    await user.click(within(panel()).getByRole('button', { name: 'Merge library to main' }));
    const alert = await within(panel()).findByRole('alert');
    expect(alert).toHaveTextContent('git refused: the working tree is busy');
    expect(within(alert).queryByRole('list')).toBeNull();
  });
});

describe('save conflict (REQ-13)', () => {
  test('Cancel keeps the editor text unsaved and the file unchanged', async () => {
    const { user, api, ref } = await openDocument('Mine\n');
    api.changeBehind(ref, 'Theirs\n');
    caretAt('Mine');
    typeText('!');
    await user.click(screen.getByRole('button', { name: 'Save document' }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('a.md changed on the server since you opened it.');
    expect(within(dialog).getAllByRole('button').map((b) => b.textContent)).toEqual(['Cancel', 'Overwrite']);
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(docText()).toBe('Mine!\n');
    expect(screen.getByLabelText('unsaved changes')).toBeInTheDocument();
    expect(new TextDecoder().decode(api.files.get(ref)!.bytes)).toBe('Theirs\n');
  });

  test('Overwrite saves again with the present hash: the file equals the editor', async () => {
    const { user, api, ref } = await openDocument('Mine\n');
    api.changeBehind(ref, 'Theirs\n');
    const present = api.files.get(ref)!.etag;
    caretAt('Mine');
    typeText('!');
    await user.click(screen.getByRole('button', { name: 'Save document' }));
    await user.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Overwrite' }));
    await vi.waitFor(() => expect(api.saves).toHaveLength(1));
    expect(api.saves[0]).toEqual({ ref, text: 'Mine!\n', ifMatch: present });
    expect(new TextDecoder().decode(api.files.get(ref)!.bytes)).toBe('Mine!\n');
    await vi.waitFor(() => expect(screen.queryByLabelText('unsaved changes')).toBeNull());
  });

  test('a document gone from the library shows the error and keeps the text', async () => {
    const { user, api } = await openDocument('Mine\n');
    api.on((req) => (req.method === 'PUT' ? { status: 409, body: { error: 'the document is gone' } } : undefined));
    caretAt('Mine');
    typeText('!');
    await user.click(screen.getByRole('button', { name: 'Save document' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('the document is gone');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(docText()).toBe('Mine!\n');
  });
});

describe('threads written by a person (REQ-15)', () => {
  test("a new thread's author is the session's username, and the thread library reads it back", async () => {
    const { user, save } = await openDocument('The estimate holds through Q3.\n', { username: 'alice.smith' });
    selectText('holds through Q3');
    await user.click(screen.getByRole('button', { name: 'Comment on selection' }));
    await user.type(screen.getByRole('textbox', { name: 'Comment' }), 'Where is this from?');
    await user.click(screen.getByRole('button', { name: 'Submit' }));
    const written = await save();
    const [thread] = parseCommentThreads(written);
    expect(thread.messages[0].author).toBe('alice.smith');
    expect(thread.messages[0].body).toBe('Where is this from?');
    expect(written).toMatch(/\[alice\.smith \| \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}\]\nWhere is this from\?/);
    expect(written).toContain('Gonq comment threads: guidance for AI agents');
  });
});

describe('moving between documents', () => {
  const two = { 'git/library/docs/b.md': 'Other\n' };

  test('leaving an unsaved document asks; Cancel stays on it, Discard opens the other', async () => {
    const { user } = await openDocument('Mine\n', { files: two });
    caretAt('Mine');
    typeText('!');
    await user.click(screen.getByRole('button', { name: /b\.md/ }));
    let dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(docText()).toBe('Mine!\n');
    expect(window.location.hash).toBe(`#/documents?ref=${encodeURIComponent(REF)}`);
    await user.click(screen.getByRole('button', { name: /b\.md/ }));
    dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByRole('button', { name: /Don.t save|Discard/ }));
    await vi.waitFor(() => expect(docText()).toBe('Other\n'));
  });

  test('a visit to another view keeps the unsaved text', async () => {
    const { user } = await openDocument('Mine\n');
    caretAt('Mine');
    typeText('!');
    await user.click(screen.getByRole('link', { name: 'Overview' }));
    await screen.findByRole('heading', { name: 'Overview' });
    await user.click(screen.getByRole('link', { name: 'Documents' }));
    expect(docText()).toBe('Mine!\n');
    expect(screen.getByLabelText('unsaved changes')).toBeInTheDocument();
  });

  test('a link to a library document opens it here; any other link is refused', async () => {
    const { api } = await openDocument('See [b](b.md) and [x](https://example.com).\n', { files: two });
    const { openLink } = await import('../editor/openLink');
    openLink('https://example.com');
    expect(await screen.findByRole('alert')).toHaveTextContent('https://example.com is not a document in the library');
    openLink('b.md');
    await vi.waitFor(() => expect(docText()).toBe('Other\n'));
    for (const r of api.requests) expect(r.path.startsWith('/api/')).toBe(true);
  });
});

test("the tree expands the open document's folders", async () => {
  await openDocument('Text\n');
  const tree = screen.getByRole('navigation', { name: 'Documents' });
  expect(within(tree).getByRole('button', { name: 'docs/' })).toHaveAttribute('aria-expanded', 'true');
  expect(within(tree).getByRole('button', { name: /a\.md/ })).toHaveAttribute('aria-current', 'page');
});

describe('the library tray and the comments panel on a narrow window (BF-092)', () => {
  const files = { 'git/library/strategy/plan.md': 'Plan\n' };
  const tray = () => screen.getByRole('complementary', { name: 'Library' });
  const isOpen = () => tray().getAttribute('data-state') === 'open';
  const expectClosed = () => {
    expect(tray()).toHaveAttribute('data-state', 'closed');
    // Closed, the tray is visibility: hidden below md, so neither the keyboard nor a screen reader reaches it.
    expect(tray()).toHaveClass('invisible', 'md:visible');
  };

  test('with no document open the tray starts open, and choosing a file closes it', async () => {
    mockApi({ files });
    const user = renderApp('#/documents');
    const tree = await screen.findByRole('navigation', { name: 'Documents' });
    expect(isOpen()).toBe(true);
    expect(screen.getByRole('button', { name: 'Library' })).toHaveAttribute('aria-expanded', 'true');
    await user.click(within(tree).getByRole('button', { name: /plan\.md/ }));
    await screen.findByTestId('editor');
    expectClosed();
    expect(screen.getByRole('button', { name: 'Library' })).toHaveAttribute('aria-expanded', 'false');
  });

  test('with a document open from a link the tray starts closed, and the Library button opens it', async () => {
    const { user } = await openDocument('Body\n');
    expectClosed();
    const button = screen.getByRole('button', { name: 'Library' });
    await user.click(button);
    expect(isOpen()).toBe(true);
    expect(screen.getByRole('button', { name: 'Close library' })).toHaveFocus();
    expect(within(tray()).getByRole('navigation', { name: 'Documents' })).toBeInTheDocument();
  });

  test('the Library button shows whether or not a document is open', async () => {
    mockApi({ files });
    const user = renderApp('#/documents');
    const tree = await screen.findByRole('navigation', { name: 'Documents' });
    expect(screen.getByRole('button', { name: 'Library' })).toBeInTheDocument();
    await user.click(within(tree).getByRole('button', { name: /plan\.md/ }));
    await screen.findByTestId('editor');
    expect(screen.getByRole('button', { name: 'Library' })).toBeInTheDocument();
  });

  test.each([
    ['its Close library button', async (user: ReturnType<typeof renderApp>) => user.click(screen.getByRole('button', { name: 'Close library' }))],
    ['the Escape key', async (user: ReturnType<typeof renderApp>) => user.keyboard('{Escape}')],
    ['a tap on the backdrop', async (user: ReturnType<typeof renderApp>) => user.click(screen.getByTestId('library-backdrop'))],
  ])('%s closes the tray and gives focus back to the Library button', async (_how, close) => {
    const { user } = await openDocument('Body\n');
    const button = screen.getByRole('button', { name: 'Library' });
    await user.click(button);
    expect(isOpen()).toBe(true);
    await close(user);
    expectClosed();
    expect(screen.queryByTestId('library-backdrop')).toBeNull();
    expect(button).toHaveFocus();
  });

  test('closing and opening the tray keeps the folders as they were and leaves unsaved changes alone', async () => {
    const { user } = await openDocument('Body\n', { files: { 'git/library/strategy/plan.md': 'Plan\n' } });
    await user.click(screen.getByRole('button', { name: 'Library' }));
    const tree = within(tray()).getByRole('navigation', { name: 'Documents' });
    const strategy = within(tree).getByRole('button', { name: 'strategy/' });
    const before = strategy.getAttribute('aria-expanded');
    await user.click(strategy);
    const toggled = strategy.getAttribute('aria-expanded');
    expect(toggled).not.toBe(before);
    await user.click(screen.getByRole('button', { name: 'Close library' }));
    caretAt('Body', 0);
    typeText('New ');
    await user.click(screen.getByRole('button', { name: 'Library' }));
    // The same folder button, not a second rendering of the tree.
    expect(within(tray()).getByRole('button', { name: 'strategy/' })).toBe(strategy);
    expect(strategy).toHaveAttribute('aria-expanded', toggled!);
    expect(docText()).toBe('New Body\n');
    expect(screen.getByLabelText('unsaved changes')).toBeInTheDocument();
  });

  test('the comments panel has a button that closes it, and the Comments button still toggles it', async () => {
    const { user } = await openDocument('Body\n');
    const comments = screen.getByRole('button', { name: 'Comments' });
    await user.click(comments);
    const panel = screen.getByRole('complementary', { name: 'Comments' });
    await user.click(within(panel).getByRole('button', { name: 'Close comments' }));
    expect(screen.queryByRole('complementary', { name: 'Comments' })).toBeNull();
    expect(comments).toHaveAttribute('aria-pressed', 'false');
    await user.click(comments);
    expect(screen.getByRole('complementary', { name: 'Comments' })).toBeInTheDocument();
    await user.click(comments);
    expect(screen.queryByRole('complementary', { name: 'Comments' })).toBeNull();
  });
});

describe('the search panel over the document view (Universal Search REQ-02, REQ-04)', () => {
  const OTHER = 'git/library/docs/b.md';
  const searchAnswer = {
    decisions: { total: 0, results: [] },
    workItems: { total: 0, results: [] },
    documents: {
      total: 2,
      results: [
        { ref: REF, id: null, name: 'library/docs/a.md', documentType: null, status: null, matched: 'text' as const },
        { ref: OTHER, id: null, name: 'library/docs/b.md', documentType: null, status: null, matched: 'name' as const },
      ],
    },
  };
  const tray = () => screen.getByRole('complementary', { name: 'Library' });
  const panel = () => screen.findByRole('dialog', { name: 'Search' });
  const headerSearch = () => within(screen.getByRole('banner')).getByRole('button', { name: 'Search' });
  const result = async (name: string) => within(await screen.findByTestId('search-results')).findByRole('link', { name });

  /** jsdom lets an element inside `[inert]` take focus; a browser does not. These tests keep the browser's rule. */
  let focusSpy: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    const focus = HTMLElement.prototype.focus;
    focusSpy = vi.spyOn(HTMLElement.prototype, 'focus').mockImplementation(function (this: HTMLElement, options?: FocusOptions) {
      if (!this.closest('[inert]')) focus.call(this, options);
    });
  });
  afterEach(() => focusSpy.mockRestore());

  test('with an unsaved edit behind the panel, Ctrl+S sends no save; after the close it saves', async () => {
    const { user, api } = await openDocument('Mine\n', { search: searchAnswer });
    caretAt('Mine');
    typeText('!');
    await user.click(headerSearch());
    await panel();
    await user.keyboard('{Control>}s{/Control}');
    await user.keyboard('{Escape}');
    await vi.waitFor(() => expect(screen.queryByRole('dialog', { name: 'Search' })).toBeNull());
    expect(api.saves).toHaveLength(0);
    expect(docText()).toBe('Mine!\n');
    await user.keyboard('{Control>}s{/Control}');
    await vi.waitFor(() => expect(api.saves).toHaveLength(1));
  });

  test('the view behind stays mounted and reads nothing again when the panel opens and closes', async () => {
    const { user, api } = await openDocument('Mine\n', { search: searchAnswer });
    const editor = screen.getByTestId('editor');
    const reads = api.requests.filter((r) => r.path.startsWith('/api/documents')).length;
    await user.click(headerSearch());
    await panel();
    await user.click(within(await panel()).getByRole('button', { name: 'Close' }));
    await vi.waitFor(() => expect(screen.queryByRole('dialog', { name: 'Search' })).toBeNull());
    expect(screen.getByTestId('editor')).toBe(editor);
    expect(api.requests.filter((r) => r.path.startsWith('/api/documents')).length).toBe(reads);
  });

  test.each([
    ['another document', 'library/docs/b.md', OTHER],
    ['the open document', 'library/docs/a.md', REF],
  ])('following %s from the panel closes the open library tray', async (_kind, name, ref) => {
    const { user } = await openDocument('Mine\n', { files: { [OTHER]: 'Other\n' }, search: searchAnswer });
    await user.click(screen.getByRole('button', { name: 'Library' }));
    expect(tray()).toHaveAttribute('data-state', 'open');
    await user.click(headerSearch());
    await user.type(within(await panel()).getByRole('textbox', { name: 'Words to find' }), 'doc{Enter}');
    await user.click(await result(name));
    await vi.waitFor(() => expect(screen.queryByRole('dialog', { name: 'Search' })).toBeNull());
    expect(window.location.hash).toBe(`#/documents?ref=${encodeURIComponent(ref)}`);
    expect(tray()).toHaveAttribute('data-state', 'closed');
    await vi.waitFor(() => expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent(ref === REF ? 'a.md' : 'b.md'));
    // The focus moves nowhere: not to the header's button, and not into the closed tray.
    expect(headerSearch()).not.toHaveFocus();
    expect(tray().contains(document.activeElement)).toBe(false);
  });

  test.each(['button', 'Escape'] as const)('a close by the %s leaves the tray as it was', async (how) => {
    const { user } = await openDocument('Mine\n', { search: searchAnswer });
    await user.click(screen.getByRole('button', { name: 'Library' }));
    await user.click(headerSearch());
    const d = await panel();
    if (how === 'button') await user.click(within(d).getByRole('button', { name: 'Close' }));
    else await user.keyboard('{Escape}');
    await vi.waitFor(() => expect(screen.queryByRole('dialog', { name: 'Search' })).toBeNull());
    expect(tray()).toHaveAttribute('data-state', 'open');
    await vi.waitFor(() => expect(headerSearch()).toHaveFocus());
  });

  test('a Ctrl+click on a document result, which opens a new tab, leaves the panel and the tray alone', async () => {
    const { user } = await openDocument('Mine\n', { search: searchAnswer });
    await user.click(screen.getByRole('button', { name: 'Library' }));
    await user.click(headerSearch());
    await user.type(within(await panel()).getByRole('textbox', { name: 'Words to find' }), 'doc{Enter}');
    const link = await result('library/docs/a.md');
    // jsdom would follow the click in this tab; a browser opens a new one.
    const stop = (e: Event) => e.preventDefault();
    document.addEventListener('click', stop);
    try {
      fireEvent.click(link, { ctrlKey: true });
    } finally {
      document.removeEventListener('click', stop);
    }
    expect(await panel()).toBeInTheDocument();
    await user.keyboard('{Escape}');
    await vi.waitFor(() => expect(screen.queryByRole('dialog', { name: 'Search' })).toBeNull());
    expect(tray()).toHaveAttribute('data-state', 'open');
  });

  test('Back from an unsaved document to a search over another shows the panel; closing it shows the question with the edit still there', async () => {
    mockApi({ files: { [REF]: 'Mine\n', [OTHER]: 'Other\n' }, search: searchAnswer });
    const user = renderApp(`#/documents?ref=${encodeURIComponent(OTHER)}&search=doc`);
    await panel();
    await user.click(await result('library/docs/a.md'));
    await vi.waitFor(() => expect(screen.queryByRole('dialog', { name: 'Search' })).toBeNull());
    await vi.waitFor(() => expect(docText()).toBe('Mine\n'));
    caretAt('Mine');
    typeText('!');
    act(() => window.history.back());
    const d = await panel();
    expect(window.location.hash).toBe(`#/documents?ref=${encodeURIComponent(OTHER)}&search=doc`);
    // The question waits behind the panel, out of reach, and gets no key.
    const question = await screen.findByRole('dialog', { name: 'Save changes to a.md?' });
    expect(question.closest('[inert]')).not.toBeNull();
    expect(d.closest('[inert]')).toBeNull();
    expect(question.contains(document.activeElement)).toBe(false);
    await user.keyboard('{Escape}');
    await vi.waitFor(() => expect(screen.queryByRole('dialog', { name: 'Search' })).toBeNull());
    expect(window.location.hash).toBe(`#/documents?ref=${encodeURIComponent(OTHER)}`);
    expect(screen.getByRole('dialog', { name: 'Save changes to a.md?' })).toBe(question);
    expect(question.closest('[inert]')).toBeNull();
    expect(docText()).toBe('Mine!\n');
    // R-4: the focus goes to the header's Search button, and the question can then be answered.
    await vi.waitFor(() => expect(headerSearch()).toHaveFocus());
    await user.click(within(question).getByRole('button', { name: 'Cancel' }));
    await vi.waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(docText()).toBe('Mine!\n');
  });
});
