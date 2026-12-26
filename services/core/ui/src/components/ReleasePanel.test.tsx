import { screen, within } from '@testing-library/react';
import { vi } from 'vitest';
import { mockApi, renderApp } from '../testing/mockApi';
import type { Release } from '../platform/releases';
import type { WorkItem } from '../platform/workItems';

/** Release REQ-01, REQ-05, REQ-06: the release section of the work item modal, through the whole page against the mocked API. */

const item = (id: string, patch: Partial<WorkItem> = {}): WorkItem => ({
  id,
  project: 'alpha',
  type: 'release',
  display_name: `Release ${id}`,
  status: 'proposed',
  assignee_user: null,
  assignee_agent_id: null,
  priority: 0,
  parked: null,
  ...patch,
});

const SHA = 'a'.repeat(40);
const COMMIT = '0123456789abcdef0123456789abcdef01234567';

const release = (patch: Partial<Release> = {}): Release => ({
  id: 'r1',
  project: 'alpha',
  name: 'Release r1',
  status: 'proposed',
  recorded: true,
  canRequest: true,
  canCancel: true,
  canApprove: false,
  canCheck: false,
  reason: 'The release is `proposed`, and only a release at `in-review` can be approved.',
  notes: null,
  candidateSha: null,
  buildIdentifier: null,
  previewUrl: null,
  baseSha: null,
  lastVersionTag: null,
  proposedVersion: null,
  proposalRule: null,
  version: null,
  mergeSha: null,
  deployedAt: null,
  tag: null,
  contents: null,
  check: null,
  criteria: [],
  ...patch,
});

const CUT: Partial<Release> = {
  status: 'in-review',
  canRequest: false,
  notes: 'First line\nSecond line',
  candidateSha: SHA,
  buildIdentifier: 'build-42',
  previewUrl: 'https://preview.example.com/alpha/',
  proposedVersion: '1.2.0',
  proposalRule: 'minor',
  mergeSha: 'b'.repeat(40),
  deployedAt: '2026-12-26T10:00:00Z',
  tag: 'v1.2.0',
  contents: {
    stories: [{ id: 's1', name: 'A person signs in', status: 'done' }],
    items: [
      { id: 't1', name: 'Fix the footer', status: 'done' },
      { id: 't2', name: 'Tidy the logs', status: 'in-review' },
    ],
    pullRequests: [{ url: 'https://code.example.com/alpha/pull/7', commit: 'c'.repeat(40), branch: 'fix/footer' }],
    commits: [COMMIT],
  },
};

function open(r: Release, patch: Partial<WorkItem> = {}) {
  const api = mockApi({ username: 'alice', workItems: [item('r1', { status: r.status, ...patch })], releases: { r1: r } });
  const user = renderApp('#/tasks?project=alpha&item=r1');
  return { api, user };
}

const dialog = () => screen.getByRole('dialog');
const section = async () => within(await screen.findByRole('dialog')).findByRole('region', { name: 'Release' });
const field = (s: HTMLElement, name: string) => s.querySelector(`[data-field="${name}"]`)!;
const reads = (api: ReturnType<typeof open>['api']) => api.requests.filter((r) => r.method === 'GET' && r.path === '/api/work-items/r1/release').length;
const posts = (api: ReturnType<typeof open>['api'], act: string) => api.requests.filter((r) => r.method === 'POST' && r.path === `/api/work-items/r1/release/${act}`);

function hold(api: ReturnType<typeof open>['api'], act: string) {
  let release: (a: { status: number; body?: unknown } | Error) => void = () => {};
  api.on((req) =>
    req.method === 'POST' && req.path === `/api/work-items/r1/release/${act}`
      ? new Promise((resolve, reject) => {
          release = (a) => (a instanceof Error ? reject(a) : resolve(a));
        })
      : undefined,
  );
  return (a: { status: number; body?: unknown } | Error) => release(a);
}

test('REQ-01 before the cut every value says "none yet", and the contents say when they are recorded', async () => {
  const { api } = open(release());
  const s = await section();
  expect(field(s, 'release-status')).toHaveTextContent('proposed');
  for (const name of ['version', 'candidate', 'build', 'preview', 'notes', 'merge', 'deployed', 'tag']) expect(field(s, name)).toHaveTextContent('none yet');
  expect(within(s).getByText('The contents are recorded when the candidate is cut.')).toBeInTheDocument();
  expect(field(s, 'proposed-version')).toBeNull();
  expect(within(s).queryByText(/only a release at `in-review`/)).toBeNull();
  expect(reads(api)).toBe(1);
});

test('REQ-01 an empty note shows "none yet"', async () => {
  open(release({ notes: '  ' }));
  expect(field(await section(), 'notes')).toHaveTextContent('none yet');
});

test('REQ-01 after the cut every value is shown, with the notes line breaks kept', async () => {
  open(release(CUT));
  const s = await section();
  expect(field(s, 'release-status')).toHaveTextContent('in-review');
  expect(field(s, 'candidate')).toHaveTextContent(SHA);
  expect(field(s, 'build')).toHaveTextContent('build-42');
  expect(field(s, 'notes').querySelector('.whitespace-pre-wrap')!.textContent).toBe('First line\nSecond line');
  expect(field(s, 'merge')).toHaveTextContent('b'.repeat(40));
  expect(field(s, 'deployed').querySelector('time')).toHaveAttribute('dateTime', '2026-12-26T10:00:00Z');
  expect(field(s, 'tag')).toHaveTextContent('v1.2.0');
  expect(field(s, 'version')).toHaveTextContent('none yet');
  expect(field(s, 'proposed-version')).toHaveTextContent('1.2.0, because of a story brings a new feature');
  // Core does not let this person approve, so there is no approval control.
  expect(within(s).queryByRole('button', { name: /approve/i })).toBeNull();
});

test('REQ-01 an approved version hides the proposal', async () => {
  open(release({ ...CUT, version: '1.2.0' }));
  const s = await section();
  expect(field(s, 'version')).toHaveTextContent('1.2.0');
  expect(field(s, 'proposed-version')).toBeNull();
});

test.each([
  ['declared', 'the version that the project declares'],
  ['first-release', 'the first release'],
  ['major', 'a pull request declares a breaking change'],
  ['minor', 'a story brings a new feature'],
  ['patch', 'only repairs and small changes'],
])('REQ-01 the proposal rule %s reads "%s"', async (rule, words) => {
  open(release({ proposedVersion: '2.0.0', proposalRule: rule }));
  expect(field(await section(), 'proposal-rule')).toHaveTextContent(words);
});

test('REQ-01 the three parts, each with its count, links to the modal, and the status at the cut', async () => {
  open(release(CUT));
  const s = await section();
  const stories = within(s).getByRole('region', { name: 'Stories' });
  const items = within(s).getByRole('region', { name: 'Work items with no story' });
  const others = within(s).getByRole('region', { name: 'Pull requests and commits with no work item' });
  expect(field(stories, 'count')).toHaveTextContent('(1)');
  expect(field(items, 'count')).toHaveTextContent('(2)');
  expect(field(others, 'count')).toHaveTextContent('(2)');
  expect(within(stories).getByRole('link', { name: 'A person signs in' })).toHaveAttribute('href', expect.stringContaining('item=s1'));
  expect(within(stories).getByText(/at the cut/)).toBeInTheDocument();
  expect(within(items).getByText(/at the cut/)).toBeInTheDocument();
  expect(items.querySelector('[data-item="t2"] [data-field="status"]')).toHaveTextContent('in-review');
  const pr = within(others).getByRole('link', { name: 'https://code.example.com/alpha/pull/7' });
  expect(pr).toHaveAttribute('target', '_blank');
  expect(pr).toHaveAttribute('rel', 'noreferrer noopener');
  expect(within(others).getByText(/fix\/footer/)).toBeInTheDocument();
  const commit = within(others).getByText(COMMIT.slice(0, 12));
  expect(commit).toHaveAttribute('title', COMMIT);
  // Long values wrap, so that the modal never scrolls sideways at 360 px.
  expect(commit.closest('li')!.className).toContain('break-all');
  expect(pr.closest('li')!.className).toContain('break-all');
});

test('REQ-01 an empty part says "None."', async () => {
  open(release({ ...CUT, contents: { stories: [], items: [], pullRequests: [], commits: [] } }));
  const s = await section();
  for (const name of ['Stories', 'Work items with no story', 'Pull requests and commits with no work item']) {
    const part = within(s).getByRole('region', { name });
    expect(field(part, 'count')).toHaveTextContent('(0)');
    expect(within(part).getByText('None.')).toBeInTheDocument();
  }
});

test('REQ-01 a javascript: preview address is text, and an https: one is a link that opens in a new tab', async () => {
  open(release({ ...CUT, previewUrl: 'javascript:alert(1)', contents: { ...CUT.contents!, pullRequests: [{ url: 'javascript:alert(2)', commit: 'c', branch: 'b' }] } }));
  const s = await section();
  expect(within(s).getByText('javascript:alert(1)').tagName).not.toBe('A');
  expect(within(s).getByText('javascript:alert(2)').tagName).not.toBe('A');
  expect([...s.querySelectorAll('a')].some((a) => (a.getAttribute('href') ?? '').startsWith('javascript'))).toBe(false);
});

test('REQ-01 an https: preview address is a link', async () => {
  open(release(CUT));
  const link = within(await section()).getByRole('link', { name: 'https://preview.example.com/alpha/' });
  expect(link).toHaveAttribute('href', 'https://preview.example.com/alpha/');
  expect(link).toHaveAttribute('target', '_blank');
  expect(link).toHaveAttribute('rel', 'noreferrer noopener');
});

test('REQ-05 a request sends the status as read, shows the answer, and the board moves the card', async () => {
  const { api, user } = open(release());
  const s = await section();
  await user.click(within(s).getByRole('button', { name: 'Request release' }));
  await vi.waitFor(() => expect(field(s, 'release-status')).toHaveTextContent('in-progress'));
  expect(JSON.parse(String(posts(api, 'request')[0].body))).toEqual({ status: 'proposed' });
  expect(api.releaseWrites).toEqual([{ act: 'request', id: 'r1', body: { status: 'proposed' } }]);
  expect(within(s).queryByRole('button', { name: 'Request release' })).toBeNull();
  await vi.waitFor(() => expect(dialog().querySelector('[data-field="status"]')).toHaveTextContent('in-progress'));
  const board = screen.getByRole('list', { name: 'Board', hidden: true });
  await vi.waitFor(() => expect(within(within(board).getByRole('listitem', { name: 'Column in-progress', hidden: true })).getByText('Release r1')).toBeInTheDocument());
});

test('REQ-06 cancel asks first: kept once, then confirmed', async () => {
  const { api, user } = open(release());
  const s = await section();
  const cancel = within(s).getByRole('button', { name: 'Cancel release' });
  await user.click(cancel);
  expect(within(s).getByText('Cancel this release? It cannot be approved afterwards.')).toBeInTheDocument();
  await vi.waitFor(() => expect(within(s).getByRole('button', { name: 'Keep it' })).toHaveFocus());
  await user.click(within(s).getByRole('button', { name: 'Keep it' }));
  expect(within(s).queryByText(/Cancel this release\?/)).toBeNull();
  await vi.waitFor(() => expect(within(s).getByRole('button', { name: 'Cancel release' })).toHaveFocus());
  expect(posts(api, 'cancel')).toHaveLength(0);
  await user.click(within(s).getByRole('button', { name: 'Cancel release' }));
  await user.click(within(s).getByRole('button', { name: 'Yes, cancel it' }));
  await vi.waitFor(() => expect(field(s, 'release-status')).toHaveTextContent('cancelled'));
  expect(JSON.parse(String(posts(api, 'cancel')[0].body))).toEqual({ status: 'proposed' });
  expect(within(s).queryByRole('button', { name: 'Cancel release' })).toBeNull();
  await vi.waitFor(() => expect(dialog().querySelector('[data-field="status"]')).toHaveTextContent('cancelled'));
});

test('REQ-05 REQ-06 no button when its can... value is false', async () => {
  open(release({ canRequest: false, canCancel: false }));
  const s = await section();
  expect(within(s).queryByRole('button')).toBeNull();
});

test('REQ-05 a project whose statuses are kept in an external tracker shows the reason as a sentence', async () => {
  open(release({ recorded: false, canRequest: false, canCancel: false, reason: "The project's statuses are kept in its external tracker, so change the release's status there." }));
  const s = await section();
  expect(field(s, 'reason')).toHaveTextContent('external tracker');
});

test('REQ-05 a 409 shows the sentence, reads again, and keeps the sentence visible', async () => {
  const { api, user } = open(release());
  const s = await section();
  // The release was cancelled behind the page after the panel read it.
  api.setRelease('r1', release({ status: 'cancelled', canRequest: false, canCancel: false }));
  const before = reads(api);
  await user.click(within(s).getByRole('button', { name: 'Request release' }));
  expect(await within(s).findByRole('alert')).toHaveTextContent('The release is `cancelled` and no longer `proposed`. Read it again.');
  await vi.waitFor(() => expect(reads(api)).toBeGreaterThan(before));
  await vi.waitFor(() => expect(field(s, 'release-status')).toHaveTextContent('cancelled'));
  expect(within(s).getByRole('alert')).toHaveTextContent('The release is `cancelled` and no longer `proposed`. Read it again.');
  expect(within(s).queryByRole('button', { name: 'Request release' })).toBeNull();
  expect(api.releaseWrites).toHaveLength(0);
});

test('REQ-05 a lost answer says so, reads again and reads the item again', async () => {
  const { api, user } = open(release());
  api.on((req) => {
    if (req.method !== 'POST' || !req.path.endsWith('/release/request')) return undefined;
    throw new TypeError('Failed to fetch');
  });
  const s = await section();
  const before = reads(api);
  const itemReads = api.requests.filter((r) => r.path === '/api/work-items/r1').length;
  await user.click(within(s).getByRole('button', { name: 'Request release' }));
  expect(await within(s).findByRole('alert')).toHaveTextContent('The release may or may not have changed. It was read again.');
  await vi.waitFor(() => expect(reads(api)).toBeGreaterThan(before));
  await vi.waitFor(() => expect(api.requests.filter((r) => r.path === '/api/work-items/r1').length).toBeGreaterThan(itemReads));
});

test('REQ-05 a double click sends one request, and every button is disabled while it runs', async () => {
  const { api, user } = open(release());
  const send = hold(api, 'request');
  const s = await section();
  await user.dblClick(within(s).getByRole('button', { name: 'Request release' }));
  await vi.waitFor(() => expect(posts(api, 'request')).toHaveLength(1));
  for (const b of within(s).getAllByRole('button')) expect(b).toBeDisabled();
  send({ status: 200, body: release({ status: 'in-progress', canRequest: false }) });
  await vi.waitFor(() => expect(field(s, 'release-status')).toHaveTextContent('in-progress'));
  expect(posts(api, 'request')).toHaveLength(1);
  expect(within(s).getByRole('button', { name: 'Cancel release' })).toBeEnabled();
});

test('REQ-05 a read that began before an act does not replace the act\'s answer', async () => {
  const { api, user } = open(release());
  const s = await section();
  let answerRead: (a: { status: number; body: unknown }) => void = () => {};
  let refuse = true;
  api.on((req) => {
    if (req.path === '/api/work-items/r1/release/request' && refuse) return { status: 409, body: { error: 'conflict', message: 'Not now.' } };
    // Only the read that follows the refusal is held; it holds the release as it was before the second request.
    if (req.path === '/api/work-items/r1/release' && refuse) {
      refuse = false;
      return new Promise((resolve) => (answerRead = resolve));
    }
    return undefined;
  });
  await user.click(within(s).getByRole('button', { name: 'Request release' }));
  await within(s).findByText('Not now.');
  // The modal's own read of the item is held back too, so that no status change starts a newer read of the release.
  api.on((req) => (req.path === '/api/work-items/r1' ? new Promise(() => {}) : undefined));
  await user.click(within(s).getByRole('button', { name: 'Request release' }));
  await vi.waitFor(() => expect(field(s, 'release-status')).toHaveTextContent('in-progress'));
  answerRead({ status: 200, body: release() });
  await new Promise((r) => setTimeout(r, 20));
  expect(field(s, 'release-status')).toHaveTextContent('in-progress');
});

test('REQ-01 a failed first read shows its message and reads again on request', async () => {
  const { api, user } = open(release());
  let fail = true;
  api.on((req) => (fail && req.path === '/api/work-items/r1/release' ? { status: 500, body: { error: 'Core is down.' } } : undefined));
  const alert = await within(await screen.findByRole('dialog')).findByText(/The release could not be read/);
  expect(alert).toHaveTextContent('Core is down.');
  fail = false;
  await user.click(within(dialog()).getByRole('button', { name: 'Read again' }));
  await section();
});

test('REQ-01 an item that is not a release reads no release', async () => {
  const api = mockApi({ username: 'alice', workItems: [item('t1', { type: 'task', display_name: 'A task' })] });
  renderApp('#/tasks?project=alpha&item=t1');
  await within(await screen.findByRole('dialog')).findByRole('heading', { name: 'A task' });
  await new Promise((r) => setTimeout(r, 20));
  expect(api.requests.some((r) => r.path.includes('/release'))).toBe(false);
  expect(within(dialog()).queryByRole('region', { name: 'Release' })).toBeNull();
});

test('REQ-01 the section asks nothing of the admin', async () => {
  const { api, user } = open(release(CUT));
  await section();
  await user.click(within(await section()).getByRole('button', { name: 'Cancel release' }));
  const hrefs = [...dialog().querySelectorAll('a')].map((a) => a.getAttribute('href') ?? '');
  for (const href of hrefs) expect(href).not.toContain('django-admin');
  expect(api.requests.every((r) => !r.path.includes('/django-admin/'))).toBe(true);
});

test('REQ-06 the mock creates a release at proposed with a work item of the type release', async () => {
  const { createRelease } = await import('../platform/releases');
  const api = mockApi({ username: 'alice' });
  const { setCsrfToken } = await import('../platform/api');
  setCsrfToken('tok');
  const made = await createRelease('alpha', 'Spring');
  expect(made).toMatchObject({ project: 'alpha', name: 'Spring', status: 'proposed' });
  expect(api.releaseWrites).toEqual([{ act: 'create', id: made.id, body: { project: 'alpha', name: 'Spring' } }]);
  const listed = await (await fetch('/api/work-items?project=alpha')).json();
  expect(listed).toEqual([expect.objectContaining({ id: made.id, type: 'release', status: 'proposed' })]);
});
