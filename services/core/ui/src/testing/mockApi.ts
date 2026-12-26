import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createElement } from 'react';
import { vi } from 'vitest';
import App from '../App';
import type { Acceptance, AcceptanceRecord, AcceptanceWrite } from '../platform/acceptance';
import type { Release, ReleaseApprovalWrite } from '../platform/releases';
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
  /**
   * What `GET /api/work-items/<id>/acceptance` answers (Story Acceptance REQ-07), by id; an item with none answers 404, as one that
   * is not a story does. `POST` to the same path writes a record against it (REQ-03), as below.
   */
  acceptance?: Record<string, Acceptance>;
  /**
   * What `GET /api/work-items/<id>/release` answers (Release REQ-01), by id; an item with none answers 404. Each act on
   * it, and `POST /api/releases`, change it as below.
   */
  releases?: Record<string, Release>;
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
  /** Each story's acceptance, copied so that a write changes this mock's answer and never the test's own. */
  const acceptances: Record<string, Acceptance> = { ...(options.acceptance ?? {}) };
  /** The bodies of the acceptance writes that Core answered 201, in order, with the item's id. */
  const acceptanceWrites: { id: string; body: AcceptanceWrite }[] = [];
  /** Each release, copied so that an act changes this mock's answer and never the test's own. */
  const releases: Record<string, Release> = { ...(options.releases ?? {}) };
  /** The release writes that Core accepted, in order: the act, the item's id (the new one, for a create) and the body. */
  const releaseWrites: { act: 'request' | 'cancel' | 'approve' | 'check' | 'create'; id: string; body: object }[] = [];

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
    // A write checks the story is in review and the read's review id is current, then stores the record, moves the story to `done`
    // or, with a rejected entry, to `in-progress`, and answers 201 with the record (REQ-03). A test scripts any other refusal with `on`.
    if (acceptance) {
      const id = decodeURIComponent(acceptance[1]);
      const found = acceptances[id];
      if (found === undefined) return { status: 404, body: { error: 'not-found', message: 'No such story.' } };
      if (method === 'GET') return { status: 200, body: found };
      if (method !== 'POST') return { status: 405, body: { error: 'GET or POST only.' } };
      const body = JSON.parse(String(req.body)) as AcceptanceWrite;
      if (found.status !== 'in-review' || body.reviewId !== found.reviewId)
        return { status: 409, body: { error: 'conflict', message: 'The story is no longer in review as you saw it.' } };
      acceptanceWrites.push({ id, body });
      const rejected = body.entries.some((e) => e.decision === 'rejected');
      const next = rejected ? 'in-progress' : 'done';
      const record: AcceptanceRecord = {
        id: `rec${acceptanceWrites.length}`,
        workItemId: id,
        projectId: workItems.find((i) => i.id === id)?.project ?? '',
        outcome: rejected ? 'rejected' : 'accepted',
        acceptedBy: username,
        recordedAt: '2026-12-26T10:00:00Z',
        deploymentId: body.deploymentId,
        revision: found.deployment?.revision ?? null,
        buildIdentifier: found.deployment?.build ?? null,
        betaUrl: found.deployment?.betaUrl ?? null,
        checkId: body.checkId,
        verdict: found.check?.verdict ?? null,
        verdictAt: body.verdictAt,
        reviewId: body.reviewId,
        entries: body.entries.map((e) => {
          const c = found.criteria.find((x) => x.criterion === e.criterion);
          return { position: c?.position ?? 0, criterion: e.criterion, decision: e.decision, note: e.note ?? null, acceptedRisk: e.acceptedRisk ?? null, verifierVerdict: c?.verdict ?? null };
        }),
      };
      acceptances[id] = { ...found, status: next, canAccept: false, reason: 'The story is not in review.', records: [record, ...found.records] };
      const index = workItems.findIndex((i) => i.id === id);
      if (index >= 0) workItems[index] = { ...workItems[index], status: next };
      return { status: 201, body: record };
    }
    // A release: the answer the test gave for the item. A request moves it from `proposed` to `in-progress`, a cancel to `cancelled`,
    // an approval to `done`, each only when the body's status is the stored one, and the listed item moves with it. The act `check`
    // names the check's status and moves the check to `ready`. The refusals are Core's; a test scripts any other with `on`.
    const release = /^\/api\/work-items\/([^/?]+)\/release(?:\/(request|cancel|approve|check))?$/.exec(path);
    if (release) {
      const id = decodeURIComponent(release[1]);
      const found = releases[id];
      if (found === undefined) return { status: 404, body: { error: 'no such release', message: 'There is no release with this id.' } };
      const act = release[2] as 'request' | 'cancel' | 'approve' | 'check' | undefined;
      if (act === undefined) return method === 'GET' ? { status: 200, body: found } : { status: 405, body: { error: 'GET only.' } };
      if (method !== 'POST') return { status: 405, body: { error: 'POST only.' } };
      const refuse = (error: string, message: string) => ({ status: 409, body: { error, message } });
      const body = JSON.parse(String(req.body)) as ReleaseApprovalWrite;
      const keys = act === 'approve' ? ['candidateSha', 'checkId', 'entries', 'notes', 'status', 'verdictAt', 'version'] : ['status'];
      if (Object.keys(body).sort().join() !== keys.join()) return { status: 400, body: { error: 'invalid body', message: `The keys must be ${keys.join(', ')}.` } };
      if (act === 'check') {
        if (found.check !== null && body.status !== found.check.status)
          return refuse('STATUS_CHANGED', `The release's check is \`${found.check.status}\` and no longer \`${body.status}\`. Read the release again.`);
        if (found.check === null || !found.canCheck) return refuse('NO_CHECK', 'The release has no check that could run again.');
        releaseWrites.push({ act, id, body });
        const again: Release = {
          ...found,
          canApprove: false,
          canCheck: false,
          reason: "The release's check is running: it is `ready`. Wait for its verdict.",
          check: { ...found.check, status: 'ready', verdict: null, verdictAt: null },
          criteria: found.criteria.map((c) => ({ ...c, verdict: null, proof: null, needs: null, readings: null })),
        };
        releases[id] = again;
        return { status: 200, body: again };
      }
      if (body.status !== found.status) return refuse('STATUS_CHANGED', `The release is \`${found.status}\` and no longer \`${body.status}\`. Read it again.`);
      if (act === 'request' && !found.canRequest)
        return refuse('NOT_PROPOSED', `The release is \`${found.status}\`, and only a release at \`proposed\` can be requested.`);
      if (act === 'cancel' && !found.canCancel) return refuse('ALREADY_CANCELLED', 'The release is already cancelled.');
      if (act === 'approve') {
        if (found.status !== 'in-review') return refuse('NOT_IN_REVIEW', `The release is \`${found.status}\`, and only a release at \`in-review\` can be approved.`);
        if (body.candidateSha !== found.candidateSha) return refuse('CANDIDATE_CHANGED', 'The candidate is not the one that was shown. Read the release again.');
        if (body.entries.map((e) => e.criterion).sort().join('\n') !== found.criteria.map((c) => c.criterion).sort().join('\n'))
          return refuse('CRITERIA_MISMATCH', 'The entries do not match the criteria.');
        if (body.checkId !== (found.check?.id ?? null) || body.verdictAt !== (found.check?.verdictAt ?? null))
          return refuse('CHECK_CHANGED', "The release's check or its verdict changed after it was shown. Read the release again.");
        if (!found.canApprove) return refuse('VERDICT_REFUSED', found.reason ?? '');
        const failed = found.criteria.filter((c) => c.verdict === 'fail').map((c) => c.criterion);
        const lacking = body.entries.filter((e) => (failed.length === 0 || failed.includes(e.criterion)) && !e.acceptedRisk?.trim());
        if (found.check !== null && found.check.verdict !== null && found.check.verdict !== 'pass' && lacking.length > 0)
          return refuse('VERDICT_REFUSED', `The release's check did not pass. These criteria need an accepted risk: ${lacking.map((e) => `"${e.criterion}"`).join('; ')}`);
      }
      const next = act === 'request' ? 'in-progress' : act === 'approve' ? 'done' : 'cancelled';
      releaseWrites.push({ act, id, body });
      const changed: Release = {
        ...found,
        status: next,
        canRequest: false,
        canCancel: act !== 'cancel' && found.recorded,
        canApprove: false,
        canCheck: false,
        reason: `The release is \`${next}\`, and only a release at \`in-review\` can be approved.`,
        ...(act === 'approve' ? { version: body.version, notes: body.notes } : {}),
      };
      releases[id] = changed;
      const index = workItems.findIndex((i) => i.id === id);
      if (index >= 0) workItems[index] = { ...workItems[index], status: next };
      return { status: 200, body: changed };
    }
    if (path === '/api/releases' && method === 'POST') {
      const body = JSON.parse(String(req.body)) as { project: string; name: string };
      const id = `rel${releaseWrites.length + 1}`;
      const made: Release = {
        id,
        project: body.project,
        name: body.name,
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
      };
      releaseWrites.push({ act: 'create', id, body });
      releases[id] = made;
      workItems.push({ id, project: body.project, type: 'release', display_name: body.name, status: 'proposed', assignee_user: null, assignee_agent_id: null, priority: 0, parked: null });
      return { status: 201, body: made };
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
    acceptanceWrites,
    releaseWrites,
    /** Replaces a release, as Core's would change behind the page: the next read gives it. */
    setRelease(id: string, r: Release) {
      releases[id] = r;
    },
    /** Replaces a story's acceptance, as Core's would change behind the page: the next read gives it. */
    setAcceptance(id: string, a: Acceptance) {
      acceptances[id] = a;
    },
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
