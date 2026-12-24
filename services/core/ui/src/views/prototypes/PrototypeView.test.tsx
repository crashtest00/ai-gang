import { screen, waitFor, within } from '@testing-library/react';
import { mockApi, renderApp } from '../../testing/mockApi';
import { mockPrototypes } from './mockPrototypes';
import type { Prototypes } from '../../platform/prototypes';

/** Prototype View REQ-02 and REQ-03, through the whole page against a stand-in for Core's route (mockPrototypes). */

const item = (id: string, project: string) => ({ id, project, status: 'ready', type: 'story', display_name: `Item ${id}`, assignee_user: null, assignee_agent_id: null, priority: 1 });
const ITEMS = [item('a1', 'alpha'), item('b1', 'beta'), item('c1', 'empty')];

const ALPHA = {
  beta: [
    { url: 'https://beta-2.example.test/', deployedSha: 'abcdef0123456789', buildIdentifier: '42', buildUrl: 'https://ci.example.test/job/42', recordedAt: '2026-12-22T10:00:00Z' },
    { url: 'https://beta-1.example.test/', deployedSha: '', buildIdentifier: '41', buildUrl: '', recordedAt: '2026-12-21T10:00:00Z' },
  ],
  previews: [
    { url: 'https://rc-b.example.test/', candidateSha: '1234567890abcdef', id: 'r2', display_name: 'Release 2', status: 'in-review', updatedAt: '2026-12-22T12:00:00Z' },
    { url: 'http://rc-a.example.test/', candidateSha: '', id: 'r1', display_name: 'Release 1', status: 'done', updatedAt: '2026-12-20T12:00:00Z' },
  ],
};

async function setup(hash: string, data: Record<string, Prototypes> = { alpha: ALPHA }) {
  const api = mockApi({ workItems: ITEMS });
  mockPrototypes(api, data);
  const user = renderApp(hash);
  await screen.findByRole('heading', { name: 'Prototypes' });
  return { api, user };
}

const entries = (kind: 'beta' | 'preview') => [...document.querySelectorAll(`[data-entry="${kind}"]`)] as HTMLElement[];

describe('the prototype view (REQ-02)', () => {
  test('lists the two lists under their headings, in the order Core returned them', async () => {
    await setup('#/prototypes?project=alpha');
    await screen.findByRole('heading', { name: 'Beta' });
    expect(screen.getByRole('heading', { name: 'Release candidates' })).toBeInTheDocument();
    await waitFor(() => expect(entries('beta')).toHaveLength(2));
    expect(entries('beta').map((e) => e.querySelector('[data-field="url"]')!.textContent)).toEqual(['https://beta-2.example.test/', 'https://beta-1.example.test/']);
    expect(entries('preview').map((e) => e.querySelector('[data-field="url"]')!.textContent)).toEqual(['https://rc-b.example.test/', 'http://rc-a.example.test/']);
  });

  test('an entry shows its commit shortened to seven characters, "—" when empty, and its time', async () => {
    await setup('#/prototypes?project=alpha');
    await waitFor(() => expect(entries('beta')).toHaveLength(2));
    const [b1, b2] = entries('beta');
    expect(b1.querySelector('[data-field="commit"]')).toHaveTextContent('abcdef0');
    expect(b2.querySelector('[data-field="commit"]')).toHaveTextContent('—');
    expect(b1.querySelector('[data-field="time"]')).toHaveTextContent('2026-12-22T10:00:00Z');
    expect(entries('preview')[0].querySelector('[data-field="commit"]')).toHaveTextContent('1234567');
  });

  test('a preview whose candidate is not yet cut (candidateSha null) shows "—" and the page still draws', async () => {
    const data = {
      alpha: {
        beta: [],
        previews: [{ url: 'https://rc-c.example.test/', candidateSha: null, id: 'r3', display_name: 'Release 3', status: 'in-progress', updatedAt: '2026-12-23T12:00:00Z' }],
      },
    };
    await setup('#/prototypes?project=alpha', data);
    await waitFor(() => expect(entries('preview')).toHaveLength(1));
    expect(entries('preview')[0].querySelector('[data-field="commit"]')).toHaveTextContent('—');
    expect(entries('preview')[0].querySelector('[data-field="url"]')).toHaveTextContent('https://rc-c.example.test/');
  });

  test('a preview shows the Release item name and status, linked to its admin page; a beta with a buildUrl links to the build', async () => {
    await setup('#/prototypes?project=alpha');
    await waitFor(() => expect(entries('preview')).toHaveLength(2));
    const p = entries('preview')[0];
    expect(within(p).getByRole('link', { name: 'Release 2' })).toHaveAttribute('href', '/django-admin/workitems/workitem/r2/change/');
    expect(p.querySelector('[data-field="status"]')).toHaveTextContent('in-review');
    const [b1, b2] = entries('beta');
    expect(b1.querySelector('[data-field="build"]')).toHaveAttribute('href', 'https://ci.example.test/job/42');
    expect(b2.querySelector('[data-field="build"]')).toBeNull();
  });

  test('a beta with no build URL (null from Core) shows no build field and no "null" text, and the rest of the entry still draws', async () => {
    const data = {
      alpha: {
        beta: [{ url: 'https://beta-3.example.test/', deployedSha: 'fedcba9876543210', buildIdentifier: '43', buildUrl: null, recordedAt: '2026-12-23T10:00:00Z' }],
        previews: [],
      },
    };
    await setup('#/prototypes?project=alpha', data);
    await waitFor(() => expect(entries('beta')).toHaveLength(1));
    const b = entries('beta')[0];
    expect(b.querySelector('[data-field="build"]')).toBeNull();
    expect(b.textContent).not.toContain('null');
    expect(b.querySelector('[data-field="url"]')).toHaveAttribute('href', 'https://beta-3.example.test/');
    expect(b.querySelector('[data-field="commit"]')).not.toBeNull();
    expect(b.querySelector('[data-field="time"]')).toHaveTextContent('2026-12-23T10:00:00Z');
  });

  test('every recorded URL opens in a new tab with rel="noopener noreferrer"', async () => {
    await setup('#/prototypes?project=alpha');
    await waitFor(() => expect(entries('beta')).toHaveLength(2));
    const links = [...document.querySelectorAll('[data-entry] a[data-field="url"], [data-entry] a[data-field="build"]')];
    expect(links).toHaveLength(5);
    for (const a of links) {
      expect(a).toHaveAttribute('target', '_blank');
      expect(a).toHaveAttribute('rel', 'noopener noreferrer');
    }
  });

  test('the page holds no iframe, and no request goes to a recorded URL', async () => {
    const { api } = await setup('#/prototypes?project=alpha');
    await waitFor(() => expect(entries('beta')).toHaveLength(2));
    expect(document.querySelector('iframe, img, script[src], embed, object')).toBeNull();
    for (const r of api.requests) expect(r.path.startsWith('/api/')).toBe(true);
  });

  test('the project picker lists the projects of the work-items answer and the choice enters the fragment and reads again', async () => {
    const { api, user } = await setup('#/prototypes', { alpha: ALPHA });
    const picker = await screen.findByRole('combobox', { name: 'Project' });
    expect(within(picker).getAllByRole('option').map((o) => o.textContent)).toEqual(['alpha', 'beta', 'empty']);
    await user.selectOptions(picker, 'beta');
    expect(window.location.hash).toBe('#/prototypes?project=beta');
    await waitFor(() => expect(api.requests.some((r) => r.path === '/api/prototypes?project=beta')).toBe(true));
  });
});

describe('only web URLs are links (REQ-03)', () => {
  test('a javascript: beta URL shows as text, not a link, and runs nothing', async () => {
    const data = {
      alpha: {
        beta: [{ url: 'javascript:alert(1)', deployedSha: 'abc', buildIdentifier: '1', buildUrl: 'javascript:alert(2)', recordedAt: '2026-12-22T10:00:00Z' }],
        previews: [{ url: 'data:text/html,x', candidateSha: 'abc', id: 'r1', display_name: 'R', status: 'done', updatedAt: '2026-12-22T10:00:00Z' }],
      },
    };
    await setup('#/prototypes?project=alpha', data);
    await waitFor(() => expect(entries('beta')).toHaveLength(1));
    const b = entries('beta')[0];
    expect(b.querySelector('[data-field="url"]')).toHaveTextContent('javascript:alert(1)');
    expect(b.querySelector('a')).toBeNull();
    const build = b.querySelector('[data-field="build"]');
    expect(build).not.toBeNull();
    expect(build!.tagName).toBe('SPAN');
    expect(build).toHaveTextContent('javascript:alert(2)');
    expect(document.querySelector('a[href^="javascript:"], a[href^="data:"]')).toBeNull();
    expect(entries('preview')[0].querySelector('[data-field="url"]')!.tagName).toBe('SPAN');
  });

  test('a project with no deploys shows the two empty notices', async () => {
    await setup('#/prototypes?project=empty');
    await screen.findByRole('heading', { name: 'Beta' });
    await waitFor(() => expect(screen.getAllByText('This project has recorded none.')).toHaveLength(2));
    expect(entries('beta')).toHaveLength(0);
  });
});
