import { screen, within } from '@testing-library/react';
import { mockApi, renderApp } from '../testing/mockApi';
import type { Parked, WorkItem, WorkItemComment } from '../platform/workItems';
import { isWebAddress } from './ParkedPanel';

/** Verdict Check and Rework REQ-09 and REQ-10 in the work item modal, through the whole page against the mocked library API. */

const PR = 'https://github.com/acme/app/pull/7';

const marker = (patch: Partial<Parked> = {}): Parked => ({
  cause: 'rework-exhausted',
  reason: 'The two rework rounds were used and the pull request still fails its check.',
  parkedAt: '2026-12-24T08:00:00Z',
  verification: { id: 'v1', name: 'Verify the login' },
  pullRequest: PR,
  ...patch,
});

const item = (id: string, patch: Partial<WorkItem> = {}): WorkItem => ({
  id,
  project: 'alpha',
  type: 'subtask',
  display_name: `Item ${id}`,
  status: 'in-review',
  assignee_user: null,
  assignee_agent_id: 'frontend-agent',
  priority: 0,
  parked: null,
  ...patch,
});

const report = (id: string, body: string): WorkItemComment => ({
  id,
  work_item_id: 's1',
  author: 'scrum-master',
  body,
  reference_file: null,
  reference_function: null,
  source_message_id: null,
  relayed_by: null,
  created_at: '2026-12-23T09:00:00Z',
});

const ITEMS: WorkItem[] = [
  item('s1', { display_name: 'Parked subtask', parked: marker() }),
  item('s2', { display_name: 'Story at the gate', type: 'story', parked: marker({ cause: 'story-check', reason: 'The story check failed.', verification: null, pullRequest: null }) }),
  item('s3', { display_name: 'Unknown cause', parked: marker({ cause: 'something-new', reason: 'A cause from a later Core.' }) }),
  item('s4', { display_name: 'Odd address', parked: marker({ pullRequest: 'javascript:alert(1)' }) }),
  item('s5', { display_name: 'No verdict', parked: marker({ cause: 'no-verdict', reason: 'No verdict was recorded.' }) }),
  item('v1', { display_name: 'Verify the login', type: 'verification' }),
  item('n1', { display_name: 'Not parked' }),
];

const DETAILS = { s1: { comments: [report('r1', 'Round 1 failed'), report('r2', 'Round 2 failed'), report('r3', 'Parked after round 2')] } };

function setup(hash: string) {
  const api = mockApi({ username: 'alice', workItems: ITEMS, details: DETAILS });
  const user = renderApp(hash);
  return { api, user };
}

const dialog = () => screen.getByRole('dialog');
const panel = () => within(dialog()).getByRole('region', { name: 'Parked' });
const resumeCalls = (api: ReturnType<typeof mockApi>) => api.requests.filter((r) => r.path.endsWith('/resume'));

test('a parked item shows its reason, time, pull request, verification and reports, and one Resume control', async () => {
  setup('#/tasks?project=alpha&item=s1');
  await within(await screen.findByRole('dialog')).findByRole('region', { name: 'Parked' });
  expect(within(panel()).getByText(/two rework rounds were used/)).toHaveAttribute('data-field', 'reason');
  expect(within(panel()).getByText('Rework rounds used up')).toBeInTheDocument();
  expect(within(panel()).getByText((_, el) => el?.tagName === 'TIME')).toHaveAttribute('dateTime', '2026-12-24T08:00:00Z');
  expect(within(panel()).getByRole('link', { name: PR })).toHaveAttribute('href', PR);
  expect(within(panel()).getByRole('link', { name: 'Verify the login' })).toHaveAttribute('href', expect.stringContaining('item=v1'));
  expect(within(panel()).getAllByRole('button')).toHaveLength(1);
  expect(within(panel()).getByRole('button', { name: 'Resume' })).toBeEnabled();
  const comments = within(dialog()).getByRole('region', { name: 'Comments' });
  for (const text of ['Round 1 failed', 'Round 2 failed', 'Parked after round 2']) expect(within(comments).getByText(text)).toBeInTheDocument();
  // The person can write first, with the modal's comment form.
  expect(within(dialog()).getByRole('form', { name: 'Add a comment' })).toBeInTheDocument();
  expect(dialog().innerHTML).not.toContain('django-admin');
});

test('an item without the marker, or from a Core that gives no parked field, shows no Parked section', async () => {
  setup('#/tasks?project=alpha&item=n1');
  await within(await screen.findByRole('dialog')).findByText('Not parked');
  expect(within(dialog()).queryByRole('region', { name: 'Parked' })).toBeNull();
});

test('a pull request address that is not http or https is shown as text, never as a link', async () => {
  setup('#/tasks?project=alpha&item=s4');
  await within(await screen.findByRole('dialog')).findByRole('region', { name: 'Parked' });
  expect(within(panel()).queryByRole('link', { name: /javascript/ })).toBeNull();
  expect(within(panel()).getByText('javascript:alert(1)')).toHaveAttribute('data-field', 'pull-request');
  expect(isWebAddress('http://x.test/1')).toBe(true);
  expect(isWebAddress('ftp://x.test/1')).toBe(false);
  expect(isWebAddress('/relative')).toBe(false);
});

test('a story parked by Story Gate has no Resume and lists its three ways to continue', async () => {
  setup('#/tasks?project=alpha&item=s2');
  await within(await screen.findByRole('dialog')).findByRole('region', { name: 'Parked' });
  expect(within(panel()).getByText('The story check failed.')).toBeInTheDocument();
  expect(within(panel()).queryByRole('button')).toBeNull();
  const ways = within(panel()).getAllByRole('listitem').map((li) => li.textContent);
  expect(ways).toEqual(['Add a subtask. Its completion starts a new check.', 'Move the story by hand to in-review, then accept it in the acceptance view on its card. That overrides the check.', 'Cancel the story.']);
});

test('a cause this version does not know still shows its reason and offers Resume', async () => {
  setup('#/tasks?project=alpha&item=s3');
  await within(await screen.findByRole('dialog')).findByRole('region', { name: 'Parked' });
  expect(within(panel()).getByText('A cause from a later Core.')).toBeInTheDocument();
  expect(within(panel()).getByText('something-new')).toBeInTheDocument();
  expect(within(panel()).getByRole('button', { name: 'Resume' })).toBeEnabled();
});

test('Resume posts an empty body with the CSRF token; the modal and the board then show the item without the marker', async () => {
  const { api, user } = setup('#/tasks?project=alpha&item=s1');
  await within(await screen.findByRole('dialog')).findByRole('region', { name: 'Parked' });
  await vi.waitFor(() => expect(screen.getByRole('checkbox', { name: /^Parked/ })).toHaveAccessibleName('Parked (5)'));
  await user.click(within(panel()).getByRole('button', { name: 'Resume' }));
  await vi.waitFor(() => expect(within(dialog()).queryByRole('region', { name: 'Parked' })).toBeNull());
  const [call] = resumeCalls(api);
  expect(call.method).toBe('POST');
  expect(call.path).toBe('/api/work-items/s1/resume');
  expect(call.body).toBeNull();
  expect(call.headers.get('X-CSRFToken')).toBe('tok');
  expect(api.resumes).toEqual(['s1']);
  // The view behind shows it too, without a new read.
  expect(screen.getByRole('checkbox', { name: /^Parked/, hidden: true })).toHaveAccessibleName('Parked (4)');
  const card = screen.getByRole('link', { name: 'Parked subtask', hidden: true });
  expect(within(card).queryByText('Parked')).toBeNull();
});

test('two clicks send one request: the button is disabled while its request runs', async () => {
  const { api, user } = setup('#/tasks?project=alpha&item=s5');
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  api.on(async (req) => {
    if (req.path.endsWith('/resume')) await held;
    return undefined;
  });
  await within(await screen.findByRole('dialog')).findByRole('region', { name: 'Parked' });
  const resume = within(panel()).getByRole('button', { name: 'Resume' });
  await user.click(resume);
  expect(resume).toBeDisabled();
  await user.click(resume);
  release();
  await vi.waitFor(() => expect(within(dialog()).queryByRole('region', { name: 'Parked' })).toBeNull());
  expect(resumeCalls(api)).toHaveLength(1);
});

test("a 409 shows Core's reason and reads the item again", async () => {
  const { api, user } = setup('#/tasks?project=alpha&item=s1');
  api.on((req) => (req.path.endsWith('/resume') ? { status: 409, body: { error: 'not-parked', message: 'Someone resumed this item already.' } } : undefined));
  await within(await screen.findByRole('dialog')).findByRole('region', { name: 'Parked' });
  const reads = api.requests.filter((r) => r.path === '/api/work-items/s1').length;
  await user.click(within(panel()).getByRole('button', { name: 'Resume' }));
  expect(await within(panel()).findByRole('alert')).toHaveTextContent('Someone resumed this item already.');
  await vi.waitFor(() => expect(api.requests.filter((r) => r.path === '/api/work-items/s1').length).toBe(reads + 1));
  expect(within(panel()).getByRole('button', { name: 'Resume' })).toBeEnabled();
});

test('a 403 with an error is a gate, not a message in the panel, and changes nothing', async () => {
  const { api, user } = setup('#/tasks?project=alpha&item=s1');
  api.on((req) => (req.path.endsWith('/resume') ? { status: 403, body: { error: 'Only a person may resume an item.' } } : undefined));
  await within(await screen.findByRole('dialog')).findByRole('region', { name: 'Parked' });
  await user.click(within(panel()).getByRole('button', { name: 'Resume' }));
  await vi.waitFor(() => expect(resumeCalls(api)).toHaveLength(1));
  expect(api.resumes).toEqual([]);
});

test("a 409 whose read again finds the marker gone still shows Core's reason, and offers no Resume", async () => {
  const { api, user } = setup('#/tasks?project=alpha&item=s1');
  let refused = false;
  api.on((req) => {
    if (req.path.endsWith('/resume')) {
      refused = true;
      return { status: 409, body: { error: 'not-parked', message: 'The item is not parked.' } };
    }
    if (refused && req.path === '/api/work-items/s1') return { status: 200, body: { ...ITEMS[0], parked: null, description: null, decision: null, commentable: true, comments: [] } };
    return undefined;
  });
  await within(await screen.findByRole('dialog')).findByRole('region', { name: 'Parked' });
  await user.click(within(panel()).getByRole('button', { name: 'Resume' }));
  await vi.waitFor(() => expect(within(dialog()).queryByRole('region', { name: 'Parked' })).toBeNull());
  expect(within(dialog()).getByRole('alert')).toHaveTextContent('The item is not parked.');
  expect(within(dialog()).queryByRole('button', { name: 'Resume' })).toBeNull();
});
