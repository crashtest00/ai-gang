import { screen, within } from '@testing-library/react';
import { vi } from 'vitest';
import { mockApi, renderApp } from '../testing/mockApi';
import type { Release, ReleaseCriterion } from '../platform/releases';
import type { WorkItem } from '../platform/workItems';

/** Release REQ-06, REQ-07 and Verdict REQ-04 to REQ-06: the check and the approval form, through the whole page against the mocked API. */

const SHA = 'a'.repeat(40);
const AT = '2026-12-26T10:00:00.123456Z';
const LATER = '2026-12-26T11:00:00.654321Z';
const RISK = 'We ship with this known fault.';

const criterion = (position: number, verdict: string | null, patch: Partial<ReleaseCriterion> = {}): ReleaseCriterion => ({
  position,
  criterion: `Story Login: criterion ${position}`,
  verdict,
  proof: verdict === 'pass' || verdict === 'fail' ? `proof ${position}` : null,
  needs: null,
  readings: null,
  ...patch,
});

/** A release in review whose check passed; Core allows the approval. */
const release = (patch: Partial<Release> = {}): Release => ({
  id: 'r1',
  project: 'alpha',
  name: 'Release r1',
  status: 'in-review',
  recorded: true,
  canRequest: false,
  canCancel: true,
  canApprove: true,
  canCheck: false,
  reason: null,
  notes: 'Draft line one\nDraft line two',
  candidateSha: SHA,
  buildIdentifier: 'build-42',
  previewUrl: 'https://preview.example.com/alpha/',
  baseSha: 'b'.repeat(40),
  lastVersionTag: 'v1.2.3',
  proposedVersion: 'v1.3.0',
  proposalRule: 'minor',
  version: null,
  mergeSha: null,
  deployedAt: null,
  tag: null,
  contents: { stories: [], items: [], pullRequests: [], commits: [] },
  check: { id: 'c1', status: 'done', verdict: 'pass', verdictAt: AT },
  criteria: [criterion(1, 'pass')],
  ...patch,
});

const FAILED: Partial<Release> = {
  check: { id: 'c1', status: 'done', verdict: 'fail', verdictAt: AT },
  criteria: [
    criterion(1, 'pass'),
    criterion(2, 'fail'),
    criterion(3, 'ambiguous', { readings: ['All links', 'Only the menu'] }),
    criterion(4, 'unverifiable', { needs: 'A copy of the data' }),
  ],
};

const NO_VERDICT: Partial<Release> = {
  canCheck: true,
  check: { id: 'c1', status: 'failed', verdict: null, verdictAt: null },
  criteria: [criterion(1, null)],
};

const RUNNING: Partial<Release> = {
  canApprove: false,
  reason: "The release's check is running: it is `in-progress`. Wait for its verdict.",
  check: { id: 'c1', status: 'in-progress', verdict: null, verdictAt: null },
  criteria: [criterion(1, null)],
};

function open(r: Release) {
  const item: WorkItem = { id: 'r1', project: 'alpha', type: 'release', display_name: 'Release r1', status: r.status, assignee_user: null, assignee_agent_id: null, priority: 0, parked: null };
  const api = mockApi({ username: 'alice', workItems: [item], releases: { r1: r } });
  const user = renderApp('#/tasks?project=alpha&item=r1');
  return { api, user };
}

type Api = ReturnType<typeof open>['api'];

const section = async () => within(await screen.findByRole('dialog')).findByRole('region', { name: 'Check and approval' });
const row = (s: HTMLElement, position: number) => s.querySelector<HTMLElement>(`[data-criterion="${position}"]`)!;
const field = (s: HTMLElement, name: string) => s.querySelector(`[data-field="${name}"]`)!;
const version = (s: HTMLElement) => within(s).getByRole('textbox', { name: 'Version to release' });
const notes = (s: HTMLElement) => within(s).getByRole('textbox', { name: 'Release notes' });
const risk = (s: HTMLElement, position: number) => within(row(s, position)).getByRole('textbox', { name: /^Accepted risk/ });
const accept = (s: HTMLElement, position: number) => within(row(s, position)).getByRole('radio', { name: 'Accept' });
const approveButton = (s: HTMLElement) => within(s).getByRole('button', { name: 'Approve release' });
const posts = (api: Api, act: string) => api.requests.filter((r) => r.method === 'POST' && r.path === `/api/work-items/r1/release/${act}`);
const sent = (api: Api, act: string, n = 0) => JSON.parse(String(posts(api, act)[n].body));
const reads = (api: Api) => api.requests.filter((r) => r.method === 'GET' && r.path === '/api/work-items/r1/release').length;

test.each([
  ['declared', 'the version that the project declares'],
  ['first-release', 'the first release'],
  ['major', 'a pull request declares a breaking change'],
  ['minor', 'a story brings a new feature'],
  ['patch', 'only repairs and small changes'],
])('R REQ-06 the form fills in the proposal and names the rule %s', async (proposalRule, words) => {
  open(release({ proposalRule }));
  const s = await section();
  expect(version(s)).toHaveValue('v1.3.0');
  expect(field(s, 'version-rule')).toHaveTextContent(`Vertair proposes v1.3.0. The reason: ${words}. You can type another version.`);
});

test('R REQ-07 the form holds the draft notes and one row for each criterion, with two choices and nothing chosen', async () => {
  const { user } = open(release(FAILED));
  const s = await section();
  expect(notes(s)).toHaveValue('Draft line one\nDraft line two');
  expect(s.querySelectorAll('[data-criterion]')).toHaveLength(4);
  for (const position of [1, 2, 3, 4]) {
    const radios = within(row(s, position)).getAllByRole('radio');
    expect(radios.map((r) => (r as HTMLInputElement).value)).toEqual(['accepted', 'accepted-with-qualification']);
    for (const r of radios) expect(r).not.toBeChecked();
  }
  expect(approveButton(s)).toBeDisabled();
  await user.click(accept(s, 1));
  expect(approveButton(s)).toBeDisabled();
});

test('R REQ-07 an approval sends what the page shows, and the release is done', async () => {
  const { api, user } = open(release(FAILED));
  const s = await section();
  await user.clear(version(s));
  expect(approveButton(s)).toBeDisabled();
  await user.type(version(s), 'v2.0.0');
  await user.clear(notes(s));
  await user.type(notes(s), 'New notes');
  await user.click(accept(s, 1));
  await user.click(accept(s, 2));
  await user.type(risk(s, 2), RISK);
  await user.click(accept(s, 3));
  await user.click(within(row(s, 4)).getByRole('radio', { name: 'Accept with qualification' }));
  expect(approveButton(s)).toBeDisabled();
  await user.type(within(row(s, 4)).getByRole('textbox', { name: 'Qualification (required)' }), 'Seen by hand');
  await user.click(approveButton(s));
  const panel = within(screen.getByRole('dialog')).getByRole('region', { name: 'Release' });
  await vi.waitFor(() => expect(field(panel, 'release-status')).toHaveTextContent('done'));
  const c = (n: number) => `Story Login: criterion ${n}`;
  expect(sent(api, 'approve')).toEqual({
    status: 'in-review',
    candidateSha: SHA,
    version: 'v2.0.0',
    notes: 'New notes',
    checkId: 'c1',
    verdictAt: AT,
    entries: [
      { criterion: c(1), decision: 'accepted' },
      { criterion: c(2), decision: 'accepted', acceptedRisk: RISK },
      { criterion: c(3), decision: 'accepted' },
      { criterion: c(4), decision: 'accepted-with-qualification', note: 'Seen by hand' },
    ],
  });
  expect(field(panel, 'version')).toHaveTextContent('v2.0.0');
  expect(field(panel, 'notes')).toHaveTextContent('New notes');
  await vi.waitFor(() => expect(screen.getByRole('dialog').querySelector('[data-field="status"]')).toHaveTextContent('done'));
  expect(within(s).queryByRole('button')).toBeNull();
  expect(within(s).queryByRole('radio')).toBeNull();
  expect(api.requests.every((r) => !r.path.includes('/django-admin/'))).toBe(true);
});

test('R REQ-07 with no criteria and no check, the approval sends null for both and no entries', async () => {
  const { api, user } = open(release({ check: null, criteria: [], notes: null }));
  const s = await section();
  expect(field(s, 'check')).toHaveTextContent('The release has no criteria, so it has no check. An approval records that there was no verdict.');
  await user.click(approveButton(s));
  await vi.waitFor(() => expect(api.releaseWrites).toHaveLength(1));
  expect(sent(api, 'approve')).toMatchObject({ version: 'v1.3.0', notes: '', checkId: null, verdictAt: null, entries: [] });
});

test('R REQ-07 a double click sends one approval, and every control is disabled while it runs', async () => {
  const { api, user } = open(release());
  let answer: (a: { status: number; body?: unknown }) => void = () => {};
  api.on((req) => (req.path.endsWith('/release/approve') ? new Promise((resolve) => (answer = resolve)) : undefined));
  const s = await section();
  await user.click(accept(s, 1));
  await user.dblClick(approveButton(s));
  await vi.waitFor(() => expect(posts(api, 'approve')).toHaveLength(1));
  for (const control of [...within(s).getAllByRole('button'), ...within(s).getAllByRole('textbox'), ...within(s).getAllByRole('radio')]) expect(control).toBeDisabled();
  answer({ status: 200, body: release({ status: 'done', canApprove: false, version: 'v1.3.0' }) });
  await vi.waitFor(() => expect(within(s).queryByRole('button')).toBeNull());
  expect(posts(api, 'approve')).toHaveLength(1);
});

test('R REQ-07 a refusal shows its message and keeps what the person typed', async () => {
  const { api, user } = open(release(FAILED));
  const message = 'The version `v1.0.0` is not above `v1.2.3`, the last version tag of the project.';
  api.on((req) => (req.path.endsWith('/release/approve') ? { status: 409, body: { error: 'VERSION_REFUSED', message } } : undefined));
  const s = await section();
  await user.clear(version(s));
  await user.type(version(s), 'v1.0.0');
  await user.type(notes(s), ' and more');
  for (const n of [1, 2, 3, 4]) await user.click(accept(s, n));
  await user.type(risk(s, 2), RISK);
  const before = reads(api);
  await user.click(approveButton(s));
  expect(await within(screen.getByRole('dialog')).findByText(message)).toHaveAttribute('role', 'alert');
  await vi.waitFor(() => expect(reads(api)).toBeGreaterThan(before));
  expect(version(s)).toHaveValue('v1.0.0');
  expect(notes(s)).toHaveValue('Draft line one\nDraft line two and more');
  expect(accept(s, 4)).toBeChecked();
  expect(risk(s, 2)).toHaveValue(RISK);
  await vi.waitFor(() => expect(approveButton(s)).toBeEnabled());
});

test('R REQ-07 a lost answer keeps the form and says that the release may have changed', async () => {
  const { api, user } = open(release());
  api.on((req) => {
    if (!req.path.endsWith('/release/approve')) return undefined;
    throw new TypeError('Failed to fetch');
  });
  const s = await section();
  await user.type(notes(s), '!');
  await user.click(accept(s, 1));
  await user.click(approveButton(s));
  expect(await within(screen.getByRole('dialog')).findByText('The release may or may not have changed. It was read again.')).toBeInTheDocument();
  expect(notes(s)).toHaveValue('Draft line one\nDraft line two!');
});

test('R REQ-07 a person who may not approve sees the reason, the verdicts and no form', async () => {
  open(release({ canApprove: false, reason: 'Your account is not in the group `assignable-users`, whose members may approve a release.' }));
  const s = await section();
  expect(field(s, 'approval-reason')).toHaveTextContent('Your account is not in the group');
  expect(field(row(s, 1), 'verdict')).toHaveTextContent('Pass');
  expect(within(s).queryByRole('textbox')).toBeNull();
  expect(within(s).queryByRole('button')).toBeNull();
});

test.each<[string, Partial<Release>]>([
  ['before the candidate is cut', { status: 'proposed', candidateSha: null }],
  ['for a project with an external tracker', { recorded: false, reason: "The project's statuses are kept in its external tracker." }],
])('R REQ-07 nothing is shown %s', async (_, patch) => {
  open(release({ canApprove: false, check: null, criteria: [], ...patch }));
  await within(await screen.findByRole('dialog')).findByRole('region', { name: 'Release' });
  expect(screen.queryByRole('region', { name: 'Check and approval' })).toBeNull();
});

test('V REQ-04 the check, its verdict, and each verdict with its proof are shown', async () => {
  open(release(FAILED));
  const s = await section();
  expect(within(s).getByRole('link', { name: 'done' })).toHaveAttribute('href', expect.stringContaining('item=c1'));
  expect(field(s, 'overall-verdict')).toHaveTextContent('Fail');
  expect(field(s, 'check').querySelector('time')).toHaveAttribute('dateTime', AT);
  expect([1, 2, 3, 4].map((n) => field(row(s, n), 'verdict').textContent)).toEqual(['Pass', 'Fail', 'Ambiguous', 'Unverifiable']);
  expect(field(row(s, 1), 'proof')).toHaveTextContent('proof 1');
  expect(field(row(s, 2), 'proof')).toHaveTextContent('proof 2');
});

test('V REQ-04 the verdicts stay on a release that is done', async () => {
  open(release({ ...FAILED, status: 'done', canApprove: false, version: 'v1.3.0', reason: 'The release is `done`, and only a release at `in-review` can be approved.' }));
  const s = await section();
  expect(field(s, 'overall-verdict')).toHaveTextContent('Fail');
  expect(field(row(s, 2), 'proof')).toHaveTextContent('proof 2');
  expect(field(s, 'approval-reason')).toBeNull();
});

test('V REQ-04 text from Core and the verifier is never HTML', async () => {
  const html = '<img src=x onerror=alert(1)>';
  open(release({ notes: html, criteria: [criterion(1, 'fail', { criterion: html, proof: html, needs: html, readings: [html] })], check: { id: 'c1', status: 'done', verdict: 'fail', verdictAt: AT } }));
  const s = await section();
  expect(within(s).getAllByText(html, { selector: 'p, span, li' })).toHaveLength(4);
  expect(screen.getByRole('dialog').querySelector('img')).toBeNull();
});

test('V REQ-05 a failing criterion has an empty risk field that says a risk is needed, and a blank one is not enough', async () => {
  const { user } = open(release(FAILED));
  const s = await section();
  expect(risk(s, 2)).toHaveValue('');
  expect(risk(s, 2)).toHaveAccessibleName('Accepted risk (a risk is needed, because this criterion failed)');
  for (const n of [1, 2, 3, 4]) await user.click(accept(s, n));
  // A risk on a passing criterion does not replace it.
  await user.type(risk(s, 1), RISK);
  expect(approveButton(s)).toBeDisabled();
  await user.type(risk(s, 2), '   ');
  expect(approveButton(s)).toBeDisabled();
  await user.type(risk(s, 2), RISK);
  expect(approveButton(s)).toBeEnabled();
});

test('V REQ-05 an ambiguous and an unverifiable criterion show their readings and need, with an optional risk', async () => {
  const { api, user } = open(release(FAILED));
  const s = await section();
  expect([...field(row(s, 3), 'readings').querySelectorAll('li')].map((li) => li.textContent)).toEqual(['All links', 'Only the menu']);
  expect(field(row(s, 4), 'needs')).toHaveTextContent('A copy of the data');
  for (const n of [3, 4]) {
    expect(risk(s, n)).toHaveAccessibleName('Accepted risk (optional)');
    expect(risk(s, n)).toHaveValue('');
  }
  for (const n of [1, 2, 3, 4]) await user.click(accept(s, n));
  await user.type(risk(s, 2), RISK);
  await user.type(risk(s, 4), 'Not checked.');
  await user.click(approveButton(s));
  await vi.waitFor(() => expect(api.releaseWrites).toHaveLength(1));
  expect(sent(api, 'approve').entries.map((e: { acceptedRisk?: string }) => e.acceptedRisk)).toEqual([undefined, RISK, undefined, 'Not checked.']);
});

test('V REQ-05 when the check failed and no criterion shows as failed, every criterion needs a risk', async () => {
  const { user } = open(release({ check: { id: 'c1', status: 'done', verdict: 'fail', verdictAt: AT }, criteria: [criterion(1, null), criterion(2, null)] }));
  const s = await section();
  for (const n of [1, 2]) {
    expect(risk(s, n)).toHaveAccessibleName(/a risk is needed, because the check did not pass/);
    await user.click(accept(s, n));
  }
  await user.type(risk(s, 1), RISK);
  expect(approveButton(s)).toBeDisabled();
  await user.type(risk(s, 2), RISK);
  expect(approveButton(s)).toBeEnabled();
});

test('V REQ-05 a verdict that arrives after the page was read is not sent: the approval names the shown one and is refused', async () => {
  const { api, user } = open(release());
  const s = await section();
  await user.type(notes(s), '!');
  await user.click(accept(s, 1));
  // The check ran again behind the page and failed.
  api.setRelease('r1', release({ check: { id: 'c1', status: 'done', verdict: 'fail', verdictAt: LATER }, criteria: [criterion(1, 'fail')] }));
  await user.click(approveButton(s));
  expect(await within(screen.getByRole('dialog')).findByRole('alert')).toHaveTextContent("The release's check or its verdict changed after it was shown. Read the release again.");
  expect(sent(api, 'approve')).toMatchObject({ checkId: 'c1', verdictAt: AT });
  expect(api.releaseWrites).toHaveLength(0);
  // The new verdict is shown, the typed values stay, and the new failure needs its own risk before the next approval.
  await vi.waitFor(() => expect(field(s, 'overall-verdict')).toHaveTextContent('Fail'));
  expect(notes(s)).toHaveValue('Draft line one\nDraft line two!');
  expect(risk(s, 1)).toHaveValue('');
  expect(approveButton(s)).toBeDisabled();
  await user.type(risk(s, 1), RISK);
  await user.click(approveButton(s));
  await vi.waitFor(() => expect(api.releaseWrites).toHaveLength(1));
  expect(sent(api, 'approve', 1)).toMatchObject({ verdictAt: LATER });
});

test('V REQ-05 V REQ-06 while the check runs, the section says so and offers no approval', async () => {
  open(release(RUNNING));
  const s = await section();
  expect(field(s, 'check')).toHaveTextContent('Check: in-progress, still running');
  expect(field(s, 'approval-reason')).toHaveTextContent("The release's check is running");
  expect(within(s).queryByRole('button')).toBeNull();
  expect(within(s).queryByRole('textbox')).toBeNull();
  expect(within(s).queryByRole('radio')).toBeNull();
});

test('V REQ-05 a check that has not started is said, with no approval', async () => {
  open(release({ canApprove: false, check: null, criteria: [criterion(1, null)], reason: "The release's check has not started. The comments on the release hold the reason when there is one." }));
  const s = await section();
  expect(field(s, 'check')).toHaveTextContent('Check: not started');
  expect(field(s, 'approval-reason')).toHaveTextContent('The comments on the release hold the reason');
  expect(within(s).queryByRole('button')).toBeNull();
});

test.each(['failed', 'cancelled', 'done'])('V REQ-06 a check at %s with no verdict offers a second run and an approval without a verdict', async (status) => {
  const { api, user } = open(release({ ...NO_VERDICT, check: { id: 'c1', status, verdict: null, verdictAt: null } }));
  const s = await section();
  expect(field(s, 'check')).toHaveTextContent(`Check: ${status}, ended with no verdict`);
  expect(within(s).getByRole('button', { name: 'Run the check again' })).toBeEnabled();
  await user.click(accept(s, 1));
  await user.click(within(s).getByRole('button', { name: 'Approve without a verdict' }));
  await vi.waitFor(() => expect(api.releaseWrites).toHaveLength(1));
  expect(sent(api, 'approve')).toMatchObject({ checkId: 'c1', verdictAt: null, entries: [{ criterion: 'Story Login: criterion 1', decision: 'accepted' }] });
});

test('V REQ-06 a second run names the status of the check, is sent once on a double click, and then the check runs', async () => {
  const { api, user } = open(release(NO_VERDICT));
  const s = await section();
  await user.dblClick(within(s).getByRole('button', { name: 'Run the check again' }));
  await vi.waitFor(() => expect(field(s, 'check')).toHaveTextContent('Check: ready, still running'));
  expect(posts(api, 'check')).toHaveLength(1);
  expect(sent(api, 'check')).toEqual({ status: 'failed' });
  expect(within(s).queryByRole('button')).toBeNull();
});

test('V REQ-06 a refused second run shows the message and the check as it is now', async () => {
  const { api, user } = open(release(NO_VERDICT));
  const s = await section();
  api.setRelease('r1', release(RUNNING));
  await user.click(within(s).getByRole('button', { name: 'Run the check again' }));
  expect(await within(screen.getByRole('dialog')).findByRole('alert')).toHaveTextContent("The release's check is `in-progress` and no longer `failed`.");
  await vi.waitFor(() => expect(field(s, 'check')).toHaveTextContent('still running'));
  expect(api.releaseWrites).toHaveLength(0);
});

test('R REQ-07 long text wraps and every field fits its row, so that nothing scrolls sideways at 360 px', async () => {
  const { user } = open(release({ criteria: [criterion(1, 'fail', { criterion: 'x'.repeat(300), proof: 'y'.repeat(300) })], check: { id: 'c1', status: 'done', verdict: 'fail', verdictAt: AT } }));
  const s = await section();
  await user.click(within(s).getByRole('radio', { name: 'Accept with qualification' }));
  for (const box of within(s).getAllByRole('textbox')) expect(box.className).toMatch(/w-full min-w-0/);
  expect(row(s, 1).querySelector('fieldset')!.className).toContain('min-w-0');
  for (const text of ['x', 'y']) expect(within(s).getByText(text.repeat(300)).className).toContain('break-words');
});
