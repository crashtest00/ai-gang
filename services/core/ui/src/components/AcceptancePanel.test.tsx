import { screen, within } from '@testing-library/react';
import { vi } from 'vitest';
import { mockApi, renderApp } from '../testing/mockApi';
import type { Acceptance, AcceptanceCriterion, AcceptanceRecord } from '../platform/acceptance';
import { onWorkItemChanged, type WorkItem } from '../platform/workItems';

/** Story Acceptance REQ-08, what a person reads, in the work item modal, through the whole page against the mocked API. */

const story = (id: string, patch: Partial<WorkItem> = {}): WorkItem => ({
  id,
  project: 'alpha',
  type: 'story',
  display_name: `Story ${id}`,
  status: 'in-review',
  assignee_user: null,
  assignee_agent_id: null,
  priority: 0,
  parked: null,
  ...patch,
});

const criterion = (position: number, patch: Partial<AcceptanceCriterion> = {}): AcceptanceCriterion => ({
  position,
  criterion: `Criterion ${position}`,
  verdict: 'pass',
  proof: `Proof ${position}`,
  needs: null,
  readings: null,
  ...patch,
});

const CRITERIA: AcceptanceCriterion[] = [
  criterion(1, { criterion: 'A person can sign in', proof: 'The login test passed.' }),
  criterion(2, { criterion: 'The list is fast', verdict: 'ambiguous', proof: null, readings: ['Under one second', 'Faster than before'] }),
  criterion(3, { criterion: 'It works offline', verdict: 'unverifiable', proof: null, needs: 'A device with no network.' }),
  criterion(4, { criterion: 'Added after the check', verdict: null, proof: null }),
];

const acceptance = (patch: Partial<Acceptance> = {}): Acceptance => ({
  status: 'in-review',
  canAccept: true,
  reason: null,
  reviewId: '7f6c1c0e-8d1f-4a55-9a49-0d1b2c3d4e5f',
  deployment: { id: 'd1', revision: 'abc1234', build: 'build-42', betaUrl: 'https://beta.example.com/alpha/' },
  check: { id: 'chk1', verdict: 'pass', verdictAt: '2026-12-25T10:00:00.123456Z' },
  criteria: CRITERIA,
  records: [],
  ...patch,
});

const record = (id: string, recordedAt: string, patch: Partial<AcceptanceRecord> = {}): AcceptanceRecord => ({
  id,
  workItemId: 's1',
  projectId: 'alpha',
  outcome: 'accepted',
  acceptedBy: 'alice',
  recordedAt,
  deploymentId: 'd1',
  revision: 'abc1234',
  buildIdentifier: 'build-42',
  betaUrl: 'https://beta.example.com/alpha/',
  checkId: 'chk1',
  verdict: 'pass',
  verdictAt: '2026-12-25T10:00:00.123456Z',
  reviewId: 'r',
  entries: [{ position: 1, criterion: 'A person can sign in', decision: 'accepted', note: null, acceptedRisk: null, verifierVerdict: 'pass' }],
  ...patch,
});

function open(a: Acceptance, item: Partial<WorkItem> = {}) {
  const api = mockApi({ username: 'alice', workItems: [story('s1', item), story('chk1', { type: 'verification', display_name: 'The check' })], acceptance: { s1: a } });
  const user = renderApp('#/tasks?project=alpha&item=s1');
  return { api, user };
}

const dialog = () => screen.getByRole('dialog');
const section = async () => within(await screen.findByRole('dialog')).findByRole('region', { name: 'Acceptance' });
const rows = (s: HTMLElement) => within(within(s).getByRole('list', { name: 'Criteria' })).getAllByRole('listitem').filter((li) => li.hasAttribute('data-criterion'));

test('a row per criterion, each with its verdict and proof, in order', async () => {
  const { api } = open(acceptance());
  const s = await section();
  const shown = rows(s);
  expect(shown).toHaveLength(4);
  expect(shown.map((r) => r.getAttribute('data-criterion'))).toEqual(['1', '2', '3', '4']);
  expect(within(shown[0]).getByText('A person can sign in')).toBeInTheDocument();
  expect(within(shown[0]).getByText('Pass')).toHaveAttribute('data-field', 'verdict');
  expect(within(shown[0]).getByText('The login test passed.')).toHaveAttribute('data-field', 'proof');
  expect(api.requests.filter((r) => r.path === '/api/work-items/s1/acceptance')).toHaveLength(1);
  // The overall verdict links to the check in the modal; each row offers three choices, none chosen in advance, and no text field yet.
  expect(within(s).getByRole('link', { name: 'Pass' })).toHaveAttribute('href', expect.stringContaining('item=chk1'));
  expect(within(s).getAllByRole('radio')).toHaveLength(12);
  for (const r of within(s).getAllByRole('radio')) expect(r).not.toBeChecked();
  expect(within(s).queryAllByRole('textbox')).toHaveLength(0);
  expect(within(s).getByRole('button', { name: 'Accept story' })).toBeDisabled();
});

test('a criterion with no verdict says "Not checked"', async () => {
  open(acceptance());
  const row = rows(await section())[3];
  expect(within(row).getByText('Not checked')).toHaveAttribute('data-field', 'verdict');
  expect(row).not.toHaveAttribute('data-attention');
});

test('an ambiguous and an unverifiable row stand out, with the readings and what is needed', async () => {
  open(acceptance());
  const [pass, ambiguous, unverifiable] = rows(await section());
  expect(pass).not.toHaveAttribute('data-attention');
  expect(ambiguous).toHaveAttribute('data-attention', 'true');
  expect(unverifiable).toHaveAttribute('data-attention', 'true');
  expect(ambiguous.className).toContain('border-caution');
  expect(unverifiable.className).toContain('border-caution');
  expect(within(ambiguous).getByText('Under one second')).toBeInTheDocument();
  expect(within(ambiguous).getByText('Faster than before')).toBeInTheDocument();
  expect(within(unverifiable).getByText('A device with no network.')).toHaveAttribute('data-field', 'needs');
  for (const r of [ambiguous, unverifiable]) expect(within(r).getByText(/check it by hand/)).toBeInTheDocument();
});

test('a story with no check says "No verifier verdict" and that the record will say so', async () => {
  open(acceptance({ check: null, criteria: CRITERIA.map((c) => ({ ...c, verdict: null, proof: null, needs: null, readings: null })) }));
  const s = await section();
  expect(within(s).getByText('No verifier verdict. The record will say so.')).toBeInTheDocument();
  expect(within(s).queryByRole('link', { name: 'Pass' })).toBeNull();
  for (const r of rows(s)) expect(within(r).getByText('Not checked')).toBeInTheDocument();
});

test('the Beta address is a link that opens in a new tab, with the revision and the build', async () => {
  open(acceptance());
  const s = await section();
  const link = within(s).getByRole('link', { name: 'https://beta.example.com/alpha/' });
  expect(link).toHaveAttribute('href', 'https://beta.example.com/alpha/');
  expect(link).toHaveAttribute('target', '_blank');
  expect(link).toHaveAttribute('rel', 'noopener noreferrer');
  expect(within(s).getByText('abc1234')).toBeInTheDocument();
  expect(within(s).getByText('build-42')).toBeInTheDocument();
});

test('a story with no deployment says so', async () => {
  open(acceptance({ deployment: null }));
  const s = await section();
  expect(within(s).getByText('No Beta deployment was found for this project.')).toBeInTheDocument();
  expect(within(s).queryByRole('link', { name: /beta\.example/ })).toBeNull();
});

test('a story with no criteria says so', async () => {
  open(acceptance({ criteria: [], canAccept: false, reason: 'The story has no acceptance criteria to accept.' }));
  const s = await section();
  expect(within(s).getByText('The story has no acceptance criteria.')).toBeInTheDocument();
  expect(within(s).queryByRole('list', { name: 'Criteria' })).toBeNull();
});

test('an account that may not accept sees the rows, no controls, and the reason', async () => {
  open(acceptance({ canAccept: false, reason: 'Your account is not one that may accept stories in this project.' }));
  const s = await section();
  expect(rows(s)).toHaveLength(4);
  expect(within(s).getByText('Your account is not one that may accept stories in this project.')).toHaveAttribute('data-field', 'reason');
  expect(within(s).queryAllByRole('button')).toHaveLength(0);
  expect(within(s).queryAllByRole('radio')).toHaveLength(0);
  expect(within(s).queryAllByRole('textbox')).toHaveLength(0);
});

test('a javascript: address is shown as text, never as a link', async () => {
  open(acceptance({ deployment: { id: 'd1', revision: 'abc1234', build: 'build-42', betaUrl: 'javascript:alert(1)' } }));
  const s = await section();
  expect(within(s).getByText('javascript:alert(1)')).toHaveAttribute('data-field', 'beta-url');
  expect(within(s).getByText('javascript:alert(1)').tagName).toBe('SPAN');
  expect(s.querySelector('a[href^="javascript"]')).toBeNull();
});

test('a proof, a reading, a need and a note with a <script> tag are text and run nothing', async () => {
  const ran = vi.fn();
  (window as unknown as { ran: () => void }).ran = ran;
  const evil = '<script>window.ran()</script><img src=x onerror="window.ran()">';
  open(
    acceptance({
      criteria: [
        criterion(1, { proof: evil }),
        criterion(2, { verdict: 'ambiguous', proof: null, readings: [evil] }),
        criterion(3, { verdict: 'unverifiable', proof: null, needs: evil }),
      ],
      records: [record('rec1', '2026-12-25T11:00:00Z', { entries: [{ position: 1, criterion: evil, decision: 'accepted', note: evil, acceptedRisk: evil, verifierVerdict: 'pass' }] })],
    }),
  );
  const s = await section();
  expect(within(s).getAllByText(evil)).toHaveLength(3);
  expect(dialog().querySelector('script')).toBeNull();
  expect(dialog().querySelector('img')).toBeNull();
  await new Promise((r) => setTimeout(r, 20));
  expect(ran).not.toHaveBeenCalled();
});

test('at done the story shows no review, and its records newest first with person, time, verdict and entries', async () => {
  const older = record('rec-old', '2026-12-20T09:00:00Z', {
    outcome: 'rejected',
    acceptedBy: 'bob',
    verdict: null,
    checkId: null,
    verdictAt: null,
    entries: [{ position: 1, criterion: 'A person can sign in', decision: 'rejected', note: 'The login fails on Safari.', acceptedRisk: null, verifierVerdict: null }],
  });
  const newer = record('rec-new', '2026-12-25T11:00:00Z', {
    entries: [
      { position: 2, criterion: 'The list is fast', decision: 'accepted-with-qualification', note: 'Fast enough for now.', acceptedRisk: 'Large lists may be slow.', verifierVerdict: 'ambiguous' },
      { position: 1, criterion: 'A person can sign in', decision: 'accepted', note: null, acceptedRisk: null, verifierVerdict: 'pass' },
    ],
  });
  // Core gives them newest first; the view keeps that order even if an answer did not.
  open(acceptance({ status: 'done', canAccept: false, reason: 'The story is not in review.', records: [older, newer] }), { status: 'done' });
  const list = await within(await screen.findByRole('dialog')).findByRole('region', { name: 'Acceptance records' });
  expect(within(dialog()).queryByRole('region', { name: 'Acceptance' })).toBeNull();
  const shown = [...list.querySelectorAll('[data-record]')] as HTMLElement[];
  expect(shown.map((r) => r.getAttribute('data-record'))).toEqual(['rec-new', 'rec-old']);
  const [n, o] = shown;
  expect(within(n).getByText('alice')).toHaveAttribute('data-field', 'accepted-by');
  expect(n.querySelector('[data-field="outcome"]')).toHaveTextContent('Accepted');
  expect(within(n).getByText(/Verifier verdict: Pass/)).toBeInTheDocument();
  expect(n.querySelector('time')).toHaveAttribute('dateTime', '2026-12-25T11:00:00Z');
  const entries = [...n.querySelectorAll('[data-entry]')].map((e) => e.getAttribute('data-entry'));
  expect(entries).toEqual(['1', '2']);
  expect(within(n).getByText('Accepted with qualification')).toBeInTheDocument();
  expect(within(n).getByText('Fast enough for now.')).toHaveAttribute('data-field', 'note');
  expect(within(n).getByText('Large lists may be slow.')).toHaveAttribute('data-field', 'risk');
  expect(within(o).getByText('bob')).toBeInTheDocument();
  expect(within(o).getByText(/^No verifier verdict/)).toBeInTheDocument();
  expect(within(o).getAllByText('Rejected')).toHaveLength(2);
  expect(within(o).getByText('The login fails on Safari.')).toBeInTheDocument();
});

test('a reopened story in review shows its review and its earlier record', async () => {
  open(acceptance({ records: [record('rec1', '2026-12-20T09:00:00Z', { outcome: 'rejected' })] }));
  await section();
  expect(within(dialog()).getByRole('region', { name: 'Acceptance records' })).toBeInTheDocument();
});

test('a story in progress with no records shows no acceptance', async () => {
  const { api } = open(acceptance({ status: 'in-progress', canAccept: false, reason: 'The story is not in review.' }), { status: 'in-progress' });
  await within(await screen.findByRole('dialog')).findByText('Story s1');
  await vi.waitFor(() => expect(api.requests.some((r) => r.path === '/api/work-items/s1/acceptance')).toBe(true));
  await new Promise((r) => setTimeout(r, 20));
  expect(within(dialog()).queryByRole('region', { name: 'Acceptance' })).toBeNull();
  expect(within(dialog()).queryByRole('region', { name: 'Acceptance records' })).toBeNull();
});

test('an item that is not a story never reads an acceptance', async () => {
  const api = mockApi({ username: 'alice', workItems: [story('chk1', { type: 'verification', display_name: 'The check' })] });
  renderApp('#/tasks?project=alpha&item=chk1');
  await within(await screen.findByRole('dialog')).findByRole('heading', { name: 'The check' });
  await new Promise((r) => setTimeout(r, 20));
  expect(api.requests.some((r) => r.path.endsWith('/acceptance'))).toBe(false);
  expect(within(dialog()).queryByRole('region', { name: 'Acceptance' })).toBeNull();
});

test('a read that fails says so and reads again on request', async () => {
  const { api, user } = open(acceptance());
  let fail = true;
  api.on((req) => (fail && req.path === '/api/work-items/s1/acceptance' ? { status: 500, body: { error: 'Core is down.' } } : undefined));
  const alert = await within(await screen.findByRole('dialog')).findByText(/The acceptance could not be read/);
  expect(alert).toHaveTextContent('Core is down.');
  fail = false;
  await user.click(within(dialog()).getByRole('button', { name: 'Read again' }));
  await section();
});

test('the section links neither to the code host nor to the admin', async () => {
  const { api } = open(
    acceptance({
      criteria: [criterion(1, { proof: 'See https://github.com/acme/app/pull/7 and /django-admin/core/workitem/' })],
      records: [record('rec1', '2026-12-20T09:00:00Z')],
    }),
  );
  await section();
  await within(dialog()).findByRole('region', { name: 'Acceptance records' });
  const hrefs = [...dialog().querySelectorAll('a')].map((a) => a.getAttribute('href') ?? '');
  for (const href of hrefs) {
    expect(href).not.toMatch(/github\.com|gitlab|bitbucket/);
    expect(href).not.toContain('django-admin');
  }
  expect(api.requests.every((r) => !r.path.includes('django-admin') && !/github\.com/.test(r.path))).toBe(true);
});

/** Story Acceptance REQ-08, what a person enters and sends. */

type User = ReturnType<typeof open>['user'];

const choose = (user: User, row: HTMLElement, label: 'Accept' | 'Accept with qualification' | 'Reject') => user.click(within(row).getByRole('radio', { name: label }));
const fill = async (user: User, row: HTMLElement, label: RegExp, text: string) => {
  const box = within(row).getByRole('textbox', { name: label });
  await user.clear(box);
  await user.type(box, text);
};
const writes = (api: ReturnType<typeof open>['api']) => api.requests.filter((r) => r.method === 'POST' && r.path === '/api/work-items/s1/acceptance');
const sent = (api: ReturnType<typeof open>['api'], n = 0) => JSON.parse(String(writes(api)[n].body)) as Record<string, unknown>;

const TWO: AcceptanceCriterion[] = [criterion(1, { criterion: 'A person can sign in' }), criterion(2, { criterion: 'The list is fast', verdict: 'ambiguous', proof: null, readings: ['Under one second'] })];

test('the button is disabled until the last row is chosen and each required text is filled', async () => {
  const { user } = open(acceptance({ criteria: TWO }));
  const s = await section();
  const [one, two] = rows(s);
  const button = () => within(s).getByRole('button', { name: /Accept story|Send back/ });
  expect(button()).toBeDisabled();
  await choose(user, one, 'Accept');
  expect(button()).toBeDisabled();
  await choose(user, two, 'Accept with qualification');
  // The qualification is required; blank text does not count.
  expect(button()).toBeDisabled();
  await fill(user, two, /Qualification/, '   ');
  expect(button()).toBeDisabled();
  await fill(user, two, /Qualification/, 'Fast enough for now.');
  expect(button()).toBeEnabled();
  await choose(user, one, 'Reject');
  expect(button()).toBeDisabled();
  await fill(user, one, /Reason/, 'The login fails on Safari.');
  expect(button()).toBeEnabled();
});

test('the button reads "Accept story", and "Send back" when one row is rejected', async () => {
  const { user } = open(acceptance({ criteria: TWO }));
  const s = await section();
  const [one, two] = rows(s);
  await choose(user, one, 'Accept');
  await choose(user, two, 'Accept with qualification');
  expect(within(s).getByRole('button', { name: 'Accept story' })).toBeInTheDocument();
  await choose(user, two, 'Reject');
  expect(within(s).getByRole('button', { name: 'Send back' })).toBeInTheDocument();
  expect(within(s).queryByRole('button', { name: 'Accept story' })).toBeNull();
  await choose(user, two, 'Accept');
  expect(within(s).getByRole('button', { name: 'Accept story' })).toBeInTheDocument();
});

test('accepting sends the last read as it came, the story moves to done, and the list behind changes', async () => {
  const { api, user } = open(acceptance({ criteria: TWO }));
  const announced: WorkItem[] = [];
  const stop = onWorkItemChanged((i) => announced.push(i));
  const s = await section();
  const [one, two] = rows(s);
  await choose(user, one, 'Accept');
  await choose(user, two, 'Accept');
  await user.click(within(s).getByRole('button', { name: 'Accept story' }));
  const done = await within(dialog()).findByRole('region', { name: 'Acceptance records' });
  expect(sent(api)).toEqual({
    reviewId: '7f6c1c0e-8d1f-4a55-9a49-0d1b2c3d4e5f',
    checkId: 'chk1',
    // The verdict time is sent as Core gave it, microseconds included.
    verdictAt: '2026-12-25T10:00:00.123456Z',
    deploymentId: 'd1',
    entries: [
      { criterion: 'A person can sign in', decision: 'accepted' },
      { criterion: 'The list is fast', decision: 'accepted' },
    ],
  });
  expect(within(done).getByText('alice')).toBeInTheDocument();
  await vi.waitFor(() => expect(within(dialog()).queryByRole('region', { name: 'Acceptance' })).toBeNull());
  await vi.waitFor(() => expect(dialog().querySelector('[data-field="status"]')).toHaveTextContent('done'));
  // The item was read again after the write, and the board behind shows the story done without a read of its own.
  const lastItemRead = api.requests.map((r) => r.path).lastIndexOf('/api/work-items/s1');
  expect(lastItemRead).toBeGreaterThan(api.requests.indexOf(writes(api)[0]));
  await vi.waitFor(() => expect(announced.some((i) => i.id === 's1' && i.status === 'done')).toBe(true));
  // The view behind is told the item as the list gives it, without the modal's own fields.
  expect(announced.find((i) => i.status === 'done')).not.toHaveProperty('comments');
  stop();
});

test('a story with no check and no deployment sends nulls', async () => {
  const { api, user } = open(acceptance({ criteria: [TWO[0]], check: null, deployment: null }));
  const s = await section();
  await choose(user, rows(s)[0], 'Accept');
  await user.click(within(s).getByRole('button', { name: 'Accept story' }));
  await within(dialog()).findByRole('region', { name: 'Acceptance records' });
  expect(sent(api)).toMatchObject({ checkId: null, verdictAt: null, deploymentId: null });
});

test('an accepted risk is sent for the first two choices only, and a note only for the last two', async () => {
  const three = [TWO[0], TWO[1], criterion(3, { criterion: 'It works offline' })];
  const { api, user } = open(acceptance({ criteria: three }));
  const s = await section();
  const [one, two, tri] = rows(s);
  await choose(user, one, 'Accept');
  await fill(user, one, /Accepted risk/, 'Old browsers untested.');
  await choose(user, two, 'Accept with qualification');
  await fill(user, two, /Qualification/, 'Fast enough for now.');
  await fill(user, two, /Accepted risk/, 'Large lists may be slow.');
  // A risk typed and then hidden by a reject is not sent.
  await choose(user, tri, 'Accept');
  await fill(user, tri, /Accepted risk/, 'Typed before rejecting.');
  await choose(user, tri, 'Reject');
  expect(within(tri).queryByRole('textbox', { name: /Accepted risk/ })).toBeNull();
  await fill(user, tri, /Reason/, 'It fails with no network.');
  await user.click(within(s).getByRole('button', { name: 'Send back' }));
  await vi.waitFor(() => expect(writes(api)).toHaveLength(1));
  expect(sent(api).entries).toEqual([
    { criterion: 'A person can sign in', decision: 'accepted', acceptedRisk: 'Old browsers untested.' },
    { criterion: 'The list is fast', decision: 'accepted-with-qualification', note: 'Fast enough for now.', acceptedRisk: 'Large lists may be slow.' },
    { criterion: 'It works offline', decision: 'rejected', note: 'It fails with no network.' },
  ]);
});

test('two equal criterion lines share one choice and send one entry', async () => {
  const { api, user } = open(acceptance({ criteria: [TWO[0], criterion(2, { criterion: 'A person can sign in' })] }));
  const s = await section();
  const [one, two] = rows(s);
  await choose(user, one, 'Accept');
  expect(within(two).getByRole('radio', { name: 'Accept' })).toBeChecked();
  await user.click(within(s).getByRole('button', { name: 'Accept story' }));
  await vi.waitFor(() => expect(writes(api)).toHaveLength(1));
  expect(sent(api).entries).toEqual([{ criterion: 'A person can sign in', decision: 'accepted' }]);
});

/** Holds the write's answer until `release` is called with it, or with an error for no answer. */
function hold(api: ReturnType<typeof open>['api']) {
  let release: (a: { status: number; body?: unknown } | Error) => void = () => {};
  api.on((req) =>
    req.method === 'POST' && req.path === '/api/work-items/s1/acceptance'
      ? new Promise((resolve, reject) => {
          release = (a) => (a instanceof Error ? reject(a) : resolve(a));
        })
      : undefined,
  );
  return (a: { status: number; body?: unknown } | Error) => release(a);
}

test('a double click sends one request, and every control is disabled while sending', async () => {
  const { api, user } = open(acceptance({ criteria: TWO }));
  const release = hold(api);
  const s = await section();
  const [one, two] = rows(s);
  await choose(user, one, 'Accept');
  await choose(user, two, 'Accept with qualification');
  await fill(user, two, /Qualification/, 'Fast enough.');
  await user.dblClick(within(s).getByRole('button', { name: 'Accept story' }));
  await vi.waitFor(() => expect(writes(api)).toHaveLength(1));
  for (const r of within(s).getAllByRole('radio')) expect(r).toBeDisabled();
  for (const t of within(s).getAllByRole('textbox')) expect(t).toBeDisabled();
  expect(within(s).getByRole('button', { name: 'Accept story' })).toBeDisabled();
  release({ status: 409, body: { error: 'conflict', message: 'Held.' } });
  await within(s).findByText('Held.');
  expect(writes(api)).toHaveLength(1);
  expect(within(s).getByRole('button', { name: 'Accept story' })).toBeEnabled();
});

test('a refusal shows the message in place, keeps the text, and reads again', async () => {
  const { api, user } = open(acceptance({ criteria: TWO }));
  api.on((req) =>
    req.method === 'POST' && req.path.endsWith('/acceptance')
      ? { status: 409, body: { error: 'stale', message: 'The check was run again. Read the new verdict first.' } }
      : undefined,
  );
  const s = await section();
  const [one, two] = rows(s);
  await choose(user, one, 'Reject');
  await fill(user, one, /Reason/, 'The login fails on Safari.');
  await choose(user, two, 'Accept');
  const readsBefore = api.requests.filter((r) => r.method === 'GET' && r.path === '/api/work-items/s1/acceptance').length;
  await user.click(within(s).getByRole('button', { name: 'Send back' }));
  expect(await within(s).findByRole('alert')).toHaveTextContent('The check was run again. Read the new verdict first.');
  await vi.waitFor(() => expect(api.requests.filter((r) => r.method === 'GET' && r.path === '/api/work-items/s1/acceptance').length).toBeGreaterThan(readsBefore));
  const [a, b] = rows(await section());
  expect(within(a).getByRole('radio', { name: 'Reject' })).toBeChecked();
  expect(within(a).getByRole('textbox', { name: /Reason/ })).toHaveValue('The login fails on Safari.');
  expect(within(b).getByRole('radio', { name: 'Accept' })).toBeChecked();
  expect(screen.getByRole('dialog')).toBeInTheDocument();
});

test('a new read after a refusal drops only the choice of a changed criterion', async () => {
  const { api, user } = open(acceptance({ criteria: TWO }));
  api.on((req) => {
    if (req.method !== 'POST' || !req.path.endsWith('/acceptance')) return undefined;
    // The story's second criterion was rewritten while the person read it.
    api.setAcceptance('s1', acceptance({ criteria: [TWO[0], criterion(2, { criterion: 'The list loads in under a second' })] }));
    return { status: 409, body: { error: 'entries', message: 'The story lacks "The list is fast".' } };
  });
  const s = await section();
  const [one, two] = rows(s);
  await choose(user, one, 'Accept with qualification');
  await fill(user, one, /Qualification/, 'Only on desktop.');
  await choose(user, two, 'Accept');
  await user.click(within(s).getByRole('button', { name: 'Accept story' }));
  await within(s).findByText('The story lacks "The list is fast".');
  await within(s).findByText('The list loads in under a second');
  const [a, b] = rows(s);
  expect(within(a).getByRole('radio', { name: 'Accept with qualification' })).toBeChecked();
  expect(within(a).getByRole('textbox', { name: /Qualification/ })).toHaveValue('Only on desktop.');
  for (const r of within(b).getAllByRole('radio')) expect(r).not.toBeChecked();
  expect(within(s).getByRole('button', { name: 'Accept story' })).toBeDisabled();
});

test('no answer, and the record was not written: the form is kept and says so', async () => {
  const { api, user } = open(acceptance({ criteria: [TWO[0]] }));
  const release = hold(api);
  const s = await section();
  await choose(user, rows(s)[0], 'Reject');
  await fill(user, rows(s)[0], /Reason/, 'It fails.');
  await user.click(within(s).getByRole('button', { name: 'Send back' }));
  await vi.waitFor(() => expect(writes(api)).toHaveLength(1));
  release(new TypeError('Failed to fetch'));
  expect(await within(s).findByRole('alert')).toHaveTextContent(/may or may not have been recorded/);
  expect(within(s).getByRole('textbox', { name: /Reason/ })).toHaveValue('It fails.');
  expect(within(s).getByRole('button', { name: 'Send back' })).toBeEnabled();
  expect(within(dialog()).queryByRole('region', { name: 'Acceptance records' })).toBeNull();
});

test('no answer, and the record was written: the next read shows the record', async () => {
  const { api, user } = open(acceptance({ criteria: [TWO[0]] }));
  api.on((req) => {
    if (req.method !== 'POST' || !req.path.endsWith('/acceptance')) return undefined;
    api.setAcceptance('s1', acceptance({ criteria: [TWO[0]], status: 'done', canAccept: false, reason: 'The story is not in review.', records: [record('rec9', '2026-12-26T10:00:00Z')] }));
    throw new TypeError('Failed to fetch');
  });
  const s = await section();
  await choose(user, rows(s)[0], 'Accept');
  await user.click(within(s).getByRole('button', { name: 'Accept story' }));
  const list = await within(dialog()).findByRole('region', { name: 'Acceptance records' });
  expect(list.querySelector('[data-record="rec9"]')).not.toBeNull();
  expect(within(dialog()).queryByRole('region', { name: 'Acceptance' })).toBeNull();
  expect(within(dialog()).getByRole('alert')).toHaveTextContent(/may or may not have been recorded/);
});

test('the modal closing while a write is out shows nothing afterwards', async () => {
  const { api, user } = open(acceptance({ criteria: [TWO[0]] }));
  const release = hold(api);
  const s = await section();
  await choose(user, rows(s)[0], 'Accept');
  await user.click(within(s).getByRole('button', { name: 'Accept story' }));
  await vi.waitFor(() => expect(writes(api)).toHaveLength(1));
  await user.click(within(dialog()).getByRole('button', { name: 'Close' }));
  expect(screen.queryByRole('dialog')).toBeNull();
  release({ status: 409, body: { error: 'conflict', message: 'Late.' } });
  await new Promise((r) => setTimeout(r, 20));
  expect(screen.queryByText('Late.')).toBeNull();
});
