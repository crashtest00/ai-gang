import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import { mockApi, renderApp } from '../testing/mockApi';
import { FakeEventSource, mockChat } from './mockChat';

/** Chat Panel REQ-01, through the whole page against a mock of Core's chat routes (the contract's routes and statuses). */
async function setup(options: { repos?: string[]; limit?: number } = {}) {
  const repos = options.repos ?? ['library'];
  const api = mockApi({ repos, files: Object.fromEntries(repos.map((r) => [`git/${r}/docs/a.md`, '# A\n'])) });
  const chat = mockChat(api, { repos, limit: options.limit });
  const user = renderApp('#/documents');
  const panel = await screen.findByRole('region', { name: 'Chat' });
  return { api, chat, user, panel };
}

const startButton = () => screen.getByRole('button', { name: 'Start session' });
const message = () => screen.getByRole('textbox', { name: 'Message' });

async function startAndOpen(env: Awaited<ReturnType<typeof setup>>) {
  await env.user.click(startButton());
  await screen.findByRole('log', { name: 'Conversation' });
  return [...env.chat.sessions.values()][0];
}

describe('the Chat panel (REQ-01)', () => {
  it('is visible with the tree, in the left panel', async () => {
    const { panel } = await setup();
    const left = screen.getByRole('complementary', { name: 'Library' });
    expect(left).toContainElement(panel);
    expect(within(left).getByRole('navigation', { name: 'Documents' })).toBeInTheDocument();
  });

  it('offers start, send, interrupt and end session, and no send or interrupt before a session is open', async () => {
    const env = await setup();
    expect(screen.queryByRole('textbox', { name: 'Message' })).toBeNull();
    const session = await startAndOpen(env);
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Interrupt' })).toBeDisabled();
    expect(screen.getByRole('button', { name: /^End session/ })).toBeInTheDocument();
    expect(session.repo).toBe('library');
  });

  it('starts with no repo when the library has one repository, and names the chosen one when it has several', async () => {
    const one = await setup();
    await startAndOpen(one);
    const post = one.api.requests.find((r) => r.method === 'POST' && r.path === '/api/chat/sessions')!;
    expect(JSON.parse(String(post.body))).toEqual({});
    expect(post.headers.get('X-CSRFToken')).toBe('tok');
    cleanup();

    const two = await setup({ repos: ['library', 'notes'] });
    await two.user.selectOptions(screen.getByRole('combobox', { name: 'Repository' }), 'notes');
    await startAndOpen(two);
    const post2 = two.api.requests.find((r) => r.method === 'POST' && r.path === '/api/chat/sessions')!;
    expect(JSON.parse(String(post2.body))).toEqual({ repo: 'notes' });
  });

  it('sends a prompt and shows the streamed reply before the turn finishes', async () => {
    const env = await setup();
    const session = await startAndOpen(env);
    await env.user.type(message(), 'Summarise the doc');
    await env.user.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(env.chat.messages).toEqual(['Summarise the doc']));
    expect(message()).toHaveValue('');
    expect(screen.getByText('Summarise the doc')).toBeInTheDocument();

    env.chat.emit(session.sessionId, { type: 'text', text: 'The doc ' });
    expect(await screen.findByText('The doc')).toBeInTheDocument();
    // The reply shows while the turn is still running.
    expect(screen.getByRole('button', { name: 'Interrupt' })).toBeEnabled();
    env.chat.emit(session.sessionId, { type: 'text', text: 'is short.' });
    expect(await screen.findByText('The doc is short.')).toBeInTheDocument();
    expect(screen.queryByText('Turn finished.')).toBeNull();

    env.chat.emit(session.sessionId, { type: 'tool_use', name: 'read_file', input: '{"path":"a.md"}' });
    expect(await screen.findByText('Tool: read_file')).toBeInTheDocument();
    env.chat.emit(session.sessionId, { type: 'turn_end' });
    expect(await screen.findByText('Turn finished.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Interrupt' })).toBeDisabled();
  });

  it('ends the current turn on interrupt and the session still takes a prompt', async () => {
    const env = await setup();
    const session = await startAndOpen(env);
    await env.user.type(message(), 'First');
    await env.user.click(screen.getByRole('button', { name: 'Send' }));
    env.chat.emit(session.sessionId, { type: 'text', text: 'working' });
    await screen.findByText('working');

    await env.user.click(screen.getByRole('button', { name: 'Interrupt' }));
    await waitFor(() => expect(env.chat.interrupts).toBe(1));
    const call = env.api.requests.find((r) => r.path.endsWith('/interrupt'))!;
    expect(call.method).toBe('POST');
    expect(call.headers.get('X-CSRFToken')).toBe('tok');
    env.chat.emit(session.sessionId, { type: 'turn_end', reason: 'interrupted' });
    expect(await screen.findByText('Turn interrupted.')).toBeInTheDocument();

    // Interrupt did not end the session: it is listed, open, and takes a prompt.
    expect(screen.getByRole('list', { name: 'Chat sessions' })).toBeInTheDocument();
    expect(env.chat.sessions.has(session.sessionId)).toBe(true);
    await env.user.type(message(), 'Second');
    await env.user.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(env.chat.messages).toEqual(['First', 'Second']));
  });

  it('removes the session from the panel and from the session list when it is ended', async () => {
    const env = await setup();
    const session = await startAndOpen(env);
    const stream = env.chat.streams(session.sessionId)[0];
    await env.user.click(screen.getByRole('button', { name: /^End session/ }));

    await waitFor(() => expect(screen.queryByRole('list', { name: 'Chat sessions' })).toBeNull());
    expect(screen.queryByRole('log', { name: 'Conversation' })).toBeNull();
    const del = env.api.requests.find((r) => r.method === 'DELETE')!;
    expect(del.path).toBe(`/api/chat/sessions/${session.sessionId}`);
    expect(del.headers.get('X-CSRFToken')).toBe('tok');
    expect(stream.readyState).toBe(2);
    // Core's own list no longer holds it.
    const listed = await (await fetch('/api/chat/sessions')).json();
    expect(listed).toEqual({ sessions: [] });
  });

  it('lists a live session after a reload, and reopening it shows its events from the first', async () => {
    const env = await setup();
    const session = await startAndOpen(env);
    env.chat.emit(session.sessionId, { type: 'text', text: 'Earlier reply.' });
    env.chat.emit(session.sessionId, { type: 'turn_end' });
    await screen.findByText('Earlier reply.');

    // The page reloads: the panel is new, the session is still live in Core.
    cleanup();
    FakeEventSource.instances.length = 0;
    renderApp('#/documents');
    const item = within(await screen.findByRole('list', { name: 'Chat sessions' })).getByRole('listitem');
    expect(item).toHaveTextContent('library');
    expect(screen.queryByRole('log', { name: 'Conversation' })).toBeNull();

    await env.user.click(within(item).getByRole('button', { name: /^Open session/ }));
    expect(await screen.findByText('Earlier reply.')).toBeInTheDocument();
    expect(await screen.findByText('Turn finished.')).toBeInTheDocument();
    expect(env.chat.streams()[0].connections).toEqual([null]);
  });

  it('lists several sessions and opens or ends each one on its own', async () => {
    const env = await setup();
    const a = env.chat.seed();
    const b = env.chat.seed();
    cleanup();
    renderApp('#/documents');
    const items = within(await screen.findByRole('list', { name: 'Chat sessions' })).getAllByRole('listitem');
    expect(items).toHaveLength(2);
    env.chat.emit(b.sessionId, { type: 'text', text: 'from b' });
    await env.user.click(within(items[1]).getByRole('button', { name: /^Open session/ }));
    expect(await screen.findByText('from b')).toBeInTheDocument();
    await env.user.click(within(items[0]).getByRole('button', { name: /^End session/ }));
    await waitFor(() => expect(env.chat.sessions.has(a.sessionId)).toBe(false));
    // The other session stays listed and open.
    expect(within(screen.getByRole('list', { name: 'Chat sessions' })).getAllByRole('listitem')).toHaveLength(1);
    expect(screen.getByText('from b')).toBeInTheDocument();
  });

  it.each([
    ['409', 409, { error: 'You already have 2 chat sessions; end one first.' }, 'You already have 2 chat sessions; end one first.'],
    ['503', 503, { error: 'The chat service did not answer in time.' }, 'The chat service did not answer in time.'],
    ['404', 404, { error: 'no such repository' }, 'no such repository'],
  ])('shows Core\'s reason when a start is refused with %s', async (_n, status, body, reason) => {
    const env = await setup();
    env.chat.refuseNext('start', status, body);
    await env.user.click(startButton());
    expect(await screen.findByRole('alert')).toHaveTextContent(reason);
    expect(screen.queryByRole('log', { name: 'Conversation' })).toBeNull();
    expect(startButton()).toBeEnabled();
  });

  it('refuses a third session through Core\'s limit and shows the reason it gives', async () => {
    const env = await setup({ limit: 1 });
    await startAndOpen(env);
    await env.user.click(startButton());
    expect(await screen.findByRole('alert')).toHaveTextContent('You already have 1 chat sessions; end one first.');
    expect(env.chat.sessions.size).toBe(1);
  });

  it('shows "Starting" while the start waits, and disables a second start', async () => {
    const env = await setup();
    const release = env.chat.holdStart();
    await env.user.click(startButton());
    expect(await screen.findByRole('button', { name: 'Starting…' })).toBeDisabled();
    release();
    await screen.findByRole('log', { name: 'Conversation' });
  });

  it('resumes a dropped stream after the last event it saw, and repeats none', async () => {
    const env = await setup();
    const session = await startAndOpen(env);
    env.chat.emit(session.sessionId, { type: 'text', text: 'one ' });
    await screen.findByText('one');
    const stream = env.chat.streams(session.sessionId)[0];
    act(() => stream.drop());
    expect(await screen.findByText('Reconnecting…')).toBeInTheDocument();
    // The agent writes while the connection is down.
    session.events.push({ id: '2', fields: { type: 'text', text: 'two ' } });
    session.events.push({ id: '3', fields: { type: 'text', text: 'three' } });
    env.chat.reconnect();
    expect(await screen.findByText('one two three')).toBeInTheDocument();
    expect(stream.connections).toEqual([null, '1']);
    expect(screen.queryByText('Reconnecting…')).toBeNull();
  });

  it('drops a session whose stream answers 404 and says it ended', async () => {
    const env = await setup();
    const session = await startAndOpen(env);
    env.chat.emit(session.sessionId, { type: 'text', text: 'hello' });
    await screen.findByText('hello');
    env.chat.vanish(session.sessionId);
    env.chat.reconnect();
    expect(await screen.findByText('The session has ended.')).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole('list', { name: 'Chat sessions' })).toBeNull());
    expect(screen.queryByRole('log', { name: 'Conversation' })).toBeNull();
  });

  it.each([
    ['503 (Redis down)', 503, { error: 'Chat is unavailable.' }],
    ['400', 400, { error: 'bad request' }],
  ])('keeps a live session listed when its stream answers %s, and opening it again retries', async (_n, status, body) => {
    const env = await setup();
    const session = await startAndOpen(env);
    env.chat.emit(session.sessionId, { type: 'text', text: 'hello' });
    await screen.findByText('hello');
    env.chat.refuseNext('events', status, body);
    act(() => env.chat.streams(session.sessionId)[0].drop());
    env.chat.reconnect();
    expect(await screen.findByRole('alert')).toHaveTextContent("The session's events could not be read. Open it again to retry.");
    // Core's list still holds the session, so the panel does too, and says nothing about it ending.
    const item = within(screen.getByRole('list', { name: 'Chat sessions' })).getByRole('listitem');
    expect(item).toHaveAttribute('data-session', session.sessionId);
    expect(screen.queryByText('The session has ended.')).toBeNull();
    expect(env.chat.sessions.has(session.sessionId)).toBe(true);
    // Opening it again connects afresh and shows its events from the first.
    await env.user.click(within(item).getByRole('button', { name: /^Open session/ }));
    expect(await screen.findByText('hello')).toBeInTheDocument();
    expect(env.chat.streams(session.sessionId)).toHaveLength(2);
    // The retry worked, so the alert that asked for it is gone.
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByText("The session's events could not be read. Open it again to retry.")).toBeNull();
  });

  it('keeps the session listed and shows both errors when the stream and the list read both fail', async () => {
    const env = await setup();
    const session = await startAndOpen(env);
    env.chat.refuseNext('events', 503, { error: 'Chat is unavailable.' });
    env.chat.refuseNext('list', 503, { error: 'Chat is unavailable.' });
    act(() => env.chat.streams(session.sessionId)[0].drop());
    env.chat.reconnect();
    expect(await screen.findByRole('alert')).toHaveTextContent("The session's events could not be read. Open it again to retry.");
    expect(screen.getByText('Chat is unavailable.')).toBeInTheDocument();
    const items = within(screen.getByRole('list', { name: 'Chat sessions' })).getAllByRole('listitem');
    expect(items.map((li) => li.getAttribute('data-session'))).toEqual([session.sessionId]);
    expect(screen.queryByText('The session has ended.')).toBeNull();
  });

  it('keeps a reopened session listed when its first connection is refused with 503', async () => {
    const env = await setup();
    const session = env.chat.seed();
    cleanup();
    renderApp('#/documents');
    const item = within(await screen.findByRole('list', { name: 'Chat sessions' })).getByRole('listitem');
    env.chat.refuseNext('events', 503, { error: 'Chat is unavailable.' });
    await env.user.click(within(item).getByRole('button', { name: /^Open session/ }));
    expect(await screen.findByRole('alert')).toHaveTextContent("The session's events could not be read.");
    expect(within(screen.getByRole('list', { name: 'Chat sessions' })).getByRole('listitem')).toHaveAttribute('data-session', session.sessionId);
  });

  it('shows an error event from the session in the conversation', async () => {
    const env = await setup();
    const session = await startAndOpen(env);
    env.chat.emit(session.sessionId, { type: 'error', message: 'the tool crashed' });
    expect(await screen.findByRole('alert')).toHaveTextContent('the tool crashed');
  });

  it('shows Core\'s refusal of a message and refreshes the list when the session is gone', async () => {
    const env = await setup();
    const session = await startAndOpen(env);
    env.chat.sessions.delete(session.sessionId);
    await env.user.type(message(), 'hello?');
    await env.user.click(screen.getByRole('button', { name: 'Send' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('no such session');
    // The text stays for the person to copy; nothing was sent.
    expect(message()).toHaveValue('hello?');
    expect(env.chat.messages).toEqual([]);
  });

  it('tells the person when the session list cannot be read (Redis down)', async () => {
    const api = mockApi({});
    const chat = mockChat(api, {});
    chat.refuseNext('list', 503, { error: 'Chat is unavailable.' });
    renderApp('#/documents');
    expect(await screen.findByText('Chat is unavailable.')).toBeInTheDocument();
    expect(startButton()).toBeEnabled();
  });

  it('uses only Core\'s chat routes for the whole flow', async () => {
    const env = await setup();
    const session = await startAndOpen(env);
    await env.user.type(message(), 'x');
    await env.user.click(screen.getByRole('button', { name: 'Send' }));
    env.chat.emit(session.sessionId, { type: 'text', text: 'y' });
    await env.user.click(screen.getByRole('button', { name: 'Interrupt' }));
    await env.user.click(screen.getByRole('button', { name: /^End session/ }));
    await waitFor(() => expect(env.chat.sessions.size).toBe(0));
    const id = session.sessionId;
    expect(env.chat.calls).toEqual([
      'GET /api/chat/sessions',
      'POST /api/chat/sessions',
      `POST /api/chat/sessions/${id}/messages`,
      `POST /api/chat/sessions/${id}/interrupt`,
      `DELETE /api/chat/sessions/${id}`,
    ]);
    // The stream is opened by the browser's EventSource at the events route.
    expect(env.chat.streams().map((s) => s.url)).toEqual([`/api/chat/sessions/${id}/events`]);
  });
});

