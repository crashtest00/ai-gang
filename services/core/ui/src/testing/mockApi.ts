import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createElement } from 'react';
import { vi } from 'vitest';
import App from '../App';
import type { Acceptance } from '../platform/acceptance';
import type { DocumentStatus, Listing, TreeEntry } from '../platform/library';
import type { SearchAnswer } from '../platform/search';
import type { WorkItem, WorkItemComment, WorkItemDetail } from '../platform/workItems';

/**
 * An in-memory stand-in for Core's library API, installed as `fetch`. It answers the calls the UI makes with
 * the shapes Core's views return, records every request, and lets a test script a refusal for any call.
 */

export interface MockFile {
  /** `git/<repo>/<path>` or an artifact id. */
  ref: string;
  bytes: Uint8Array;
  /** The artifact record's id, for a registered document. */
  id?: string;
  status?: DocumentStatus;
}

export interface MockOptions {
  username?: string;
  /** `git/<repo>/<path>` → text, or full entries. */
  files?: Record<string, string | Omit<MockFile, 'ref'>>;
  repos?: string[];
  artifacts?: { id: string; originalFilename: string; bytes: Uint8Array }[];
  workItems?: WorkItem[];
  /** What `GET /api/work-items/<id>` adds to a listed item (Work Item Modal REQ-03), by id; the default is a plain item, commentable, with no comments and the null that Core sends for no description. */
  details?: Record<string, Partial<Pick<WorkItemDetail, 'description' | 'comments' | 'decision' | 'commentable'>>>;
  unmerged?: Record<string, number>;
  /** What `GET /api/work-items/<id>/acceptance` answers (Story Acceptance REQ-07), by id; an item with none answers 404, as one that is not a story does. */
  acceptance?: Record<string, Acceptance>;
  /** The answer to `GET /api/search` (Universal Search), or a function of the searched text that gives it; three empty groups when none is given. */
  search?: SearchAnswer | ((q: string) => SearchAnswer);
}

/** What `GET /api/search` answers when a test gives no answer: three groups with nothing in them. */
export const EMPTY_SEARCH: SearchAnswer = {
  decisions: { total: 0, results: [] },
  workItems: { total: 0, results: [] },
  documents: { total: 0, results: [] },
};

export interface Recorded {
  method: string;
  path: string;
  headers: Headers;
  body: string | Uint8Array | null;
}

type Answer = { status: number; body?: unknown; headers?: Record<string, string> };
type Override = (req: Recorded) => Answer | undefined | Promise<Answer | undefined>;

const enc = new TextEncoder();
const dec = new TextDecoder();

let etagSeq = 0;
const nextEtag = () => `"e${++etagSeq}"`;

export function mockApi(options: MockOptions = {}) {
  const username = options.username ?? 'alice';
  const repos = options.repos ?? ['library'];
  const files = new Map<string, MockFile & { etag: string }>();
  for (const [ref, v] of Object.entries(options.files ?? {})) {
    const f = typeof v === 'string' ? { bytes: enc.encode(v) } : v;
    files.set(ref, { ref, etag: nextEtag(), ...f });
  }
  for (const a of options.artifacts ?? []) files.set(a.id, { ref: a.id, id: a.id, bytes: a.bytes, etag: nextEtag() });
  const requests: Recorded[] = [];
  const overrides: Override[] = [];
  /** The texts written by each PUT, in order. */
  const saves: { ref: string; text: string; ifMatch: string | null }[] = [];
  /** The same texts alone, for tests that read only what was written. */
  const texts: string[] = [];
  const unmerged = { ...(options.unmerged ?? {}) };
  const comments: Record<string, WorkItemComment[]> = {};
  let statusSets: { id: string; status: string }[] = [];
  /** The ids of the items resumed by `POST /api/work-items/<id>/resume`, in order (Verdict Check and Rework REQ-10). */
  const resumes: string[] = [];
  /** The work items, copied so that a Resume changes this mock's items and never the test's own array. */
  const workItems: WorkItem[] = [...(options.workItems ?? [])];

  function tree(repo: string): TreeEntry[] {
    const root: TreeEntry[] = [];
    const prefix = `git/${repo}/`;
    for (const f of [...files.values()].filter((x) => x.ref.startsWith(prefix)).sort((a, b) => a.ref.localeCompare(b.ref))) {
      const parts = f.ref.slice(prefix.length).split('/');
      let level = root;
      for (const dir of parts.slice(0, -1)) {
        let d = level.find((e): e is Extract<TreeEntry, { type: 'directory' }> => e.type === 'directory' && e.name === dir);
        if (d === undefined) {
          d = { name: dir, type: 'directory', children: [] };
          level.push(d);
        }
        level = d.children;
      }
      level.push({
        name: parts[parts.length - 1],
        type: 'file',
        ref: f.ref,
        id: f.id ?? null,
        ...(f.status ? { documentType: f.status.documentType, status: f.status.status } : {}),
      });
    }
    return root;
  }

  function listing(): Listing {
    return {
      git: repos.map((repo) => ({ repo, tree: tree(repo), unmerged: unmerged[repo] ?? 0 })),
      artifacts: (options.artifacts ?? []).map((a) => ({ id: a.id, originalFilename: a.originalFilename, source: 'upload' })),
    };
  }

  function byId(id: string) {
    return [...files.values()].find((f) => f.id === id);
  }

  async function answer(req: Recorded): Promise<Answer> {
    for (const o of overrides) {
      const a = await o(req);
      if (a !== undefined) return a;
    }
    const { method, path } = req;
    if (path === '/api/me') return { status: 200, body: { username, csrfToken: 'tok' } };
    if (path === '/api/documents' && method === 'GET') return { status: 200, body: listing() };
    // No decision, unless a test installs `mockDecisions`.
    if (path.split('?')[0] === '/api/decisions' && method === 'GET') return { status: 200, body: [] };
    if (path.split('?')[0] === '/api/search' && method === 'GET') {
      const q = new URL(path, 'http://x').searchParams.get('q') ?? '';
      const given = options.search;
      return { status: 200, body: given === undefined ? EMPTY_SEARCH : typeof given === 'function' ? given(q) : given };
    }
    // Resume clears the marker of a parked item, in place, so later reads give the item without it; any other item is refused with 409.
    const resume = /^\/api\/work-items\/([^/?]+)\/resume$/.exec(path);
    if (resume) {
      const id = decodeURIComponent(resume[1]);
      const index = workItems.findIndex((i) => i.id === id);
      if (index < 0) return { status: 404, body: { error: 'no such work item' } };
      if (method !== 'POST') return { status: 405, body: { error: 'POST only.' } };
      const listed = workItems[index];
      if (!listed.parked) return { status: 409, body: { error: 'not-parked', message: 'The item is not parked.' } };
      resumes.push(id);
      const cleared: WorkItem = { ...listed, parked: null };
      workItems[index] = cleared;
      return { status: 200, body: cleared };
    }
    // A story's acceptance: the answer the test gave for the item, read only; anything else is 404, as Core answers for an item that is not a story.
    const acceptance = /^\/api\/work-items\/([^/?]+)\/acceptance$/.exec(path);
    if (acceptance) {
      const found = options.acceptance?.[decodeURIComponent(acceptance[1])];
      if (found === undefined) return { status: 404, body: { error: 'no such story' } };
      if (method !== 'GET') return { status: 405, body: { error: 'GET only.' } };
      return { status: 200, body: found };
    }
    const one = /^\/api\/work-items\/([^/?]+)(\/comments)?$/.exec(path);
    if (one) {
      const id = decodeURIComponent(one[1]);
      const listed = workItems.find((i) => i.id === id);
      if (listed === undefined) return { status: 404, body: { error: 'no such work item' } };
      const extra = (comments[id] ??= [...(options.details?.[id]?.comments ?? [])]);
      if (one[2] === undefined) {
        const d = options.details?.[id] ?? {};
        const detail: WorkItemDetail = { description: null, decision: null, commentable: true, ...d, ...listed, comments: extra } as WorkItemDetail;
        return { status: 200, body: detail };
      }
      if (method !== 'POST') return { status: 405, body: { error: 'POST only.' } };
      const text = (JSON.parse(String(req.body)) as { body: string }).body;
      const comment: WorkItemComment = {
        id: `c${extra.length + 1}`,
        work_item_id: id,
        author: username,
        body: text,
        reference_file: null,
        reference_function: null,
        source_message_id: null,
        relayed_by: null,
        created_at: '2026-12-24T10:00:00Z',
      };
      extra.push(comment);
      return { status: 201, body: comment };
    }
    if (path.split('?')[0] === '/api/work-items') {
      const q = new URL(path, 'http://x').searchParams;
      let items = workItems;
      if (q.get('project')) items = items.filter((i) => i.project === q.get('project'));
      if (q.get('type')) items = items.filter((i) => i.type === q.get('type'));
      if (q.get('assignee') === 'me') items = items.filter((i) => i.assignee_user === username);
      return { status: 200, body: items };
    }
    const status = /^\/api\/documents\/([^/]+)\/status$/.exec(path);
    if (status) {
      const f = byId(decodeURIComponent(status[1]));
      if (f?.status === undefined) return { status: 404, body: { error: 'no such document' } };
      if (method === 'POST') {
        const next = (JSON.parse(String(req.body)) as { status: string }).status;
        statusSets = [...statusSets, { id: f.id!, status: next }];
        f.status = {
          ...f.status,
          status: next,
          statusHistory: [...f.status.statusHistory, { previousStatus: f.status.status, newStatus: next, actor: username, changedAt: '2026-12-22T10:00:00Z' }],
        };
      }
      return { status: 200, body: f.status };
    }
    if (path === '/api/merge' && method === 'POST') {
      const { repo } = JSON.parse(String(req.body)) as { repo: string };
      const had = unmerged[repo] ?? 0;
      unmerged[repo] = 0;
      return { status: 200, body: { result: had > 0 ? 'merged' : 'nothing to merge', commit: 'abc123' } };
    }
    const doc = /^\/api\/documents\/(.+)$/.exec(path);
    if (doc) {
      const ref = doc[1].split('/').map(decodeURIComponent).join('/');
      const f = files.get(ref);
      if (f === undefined) return { status: 404, body: { error: 'no such document' } };
      if (method === 'GET') return { status: 200, body: f.bytes, headers: { ETag: f.etag } };
      if (method === 'PUT') {
        const ifMatch = req.headers.get('If-Match');
        if (ifMatch !== f.etag) return { status: 409, body: { error: 'the document changed since it was read', etag: f.etag } };
        const text = dec.decode(req.body as Uint8Array);
        saves.push({ ref, text, ifMatch });
        texts.push(text);
        f.bytes = enc.encode(text);
        f.etag = nextEtag();
        if (ref.startsWith('git/')) unmerged[ref.split('/')[1]] = (unmerged[ref.split('/')[1]] ?? 0) + 1;
        return { status: 200, body: { etag: f.etag }, headers: { ETag: f.etag } };
      }
    }
    return { status: 404, body: { error: `mock: no route for ${method} ${path}` } };
  }

  const fetchMock = vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const path = typeof input === 'string' ? input : input instanceof URL ? input.pathname + input.search : input.url;
    const raw = init.body;
    // jsdom and Node each have their own typed-array classes, so bytes are recognised by shape, not by class.
    const body = raw == null ? null : typeof raw === 'string' ? raw : ArrayBuffer.isView(raw) ? new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength) : new Uint8Array(raw as ArrayBuffer);
    const req: Recorded = { method: (init.method ?? 'GET').toUpperCase(), path, headers: new Headers(init.headers), body };
    requests.push(req);
    const a = await answer(req);
    const payload = ArrayBuffer.isView(a.body) ? Uint8Array.from(a.body as Uint8Array) : JSON.stringify(a.body ?? {});
    return new Response(payload as BodyInit, { status: a.status, headers: a.headers });
  });
  vi.stubGlobal('fetch', fetchMock);

  return {
    username,
    requests,
    saves,
    texts,
    files,
    get statusSets() {
      return statusSets;
    },
    unmerged,
    resumes,
    /** Answers matching calls with `fn`'s answer before the default handling; return undefined to pass. */
    on(fn: Override) {
      overrides.push(fn);
    },
    /** Changes a file as another writer would: new bytes, a new ETag. */
    changeBehind(ref: string, text: string) {
      const f = files.get(ref)!;
      f.bytes = enc.encode(text);
      f.etag = nextEtag();
    },
    /** The last text written to `ref`. */
    lastSave(ref?: string) {
      const list = ref === undefined ? saves : saves.filter((s) => s.ref === ref);
      return list[list.length - 1]?.text;
    },
  };
}

export type MockApi = ReturnType<typeof mockApi>;

/** Renders the whole page at `hash`. */
export function renderApp(hash = '#/overview') {
  window.location.hash = hash;
  const user = userEvent.setup();
  render(createElement(App));
  return user;
}

/**
 * Opens `text` as `git/library/docs/a.md` in the document view, through the page as a person does: the tree,
 * then the file. Resolves once the editor shows it.
 */
export async function openDocument(text: string, options: MockOptions = {}) {
  const ref = 'git/library/docs/a.md';
  const api = mockApi({ ...options, files: { [ref]: text, ...(options.files ?? {}) } });
  const user = renderApp(`#/documents?ref=${encodeURIComponent(ref)}`);
  await screen.findByTestId('editor');
  /** Saves with the Save button; resolves the text written. */
  const save = async () => {
    const before = api.saves.length;
    await user.click(screen.getByRole('button', { name: 'Save document' }));
    await vi.waitFor(() => {
      if (api.saves.length === before) throw new Error('not saved yet');
    });
    return api.lastSave(ref)!;
  };
  return { user, api, ref, save };
}
