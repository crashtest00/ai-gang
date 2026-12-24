// The document view's platform layer: Gonq's file and folder access, rewritten to call Core's library API.
import { ApiError, call, getJson, postJson, setCsrfToken } from './api';

/** GET /api/me: the person Core's session names. */
export interface Me {
  username: string;
}

/** One entry of a repository's tree in GET /api/documents. */
export type TreeEntry =
  | { name: string; type: 'directory'; children: TreeEntry[] }
  | {
      name: string;
      type: 'file';
      /** `git/<repo>/<path>`: the record path, which is also the document's ref. */
      ref: string;
      /** The artifact record's id; null for a file with no record. */
      id: string | null;
      /** Only on a registered document (REQ-05). */
      documentType?: string | null;
      status?: string | null;
    };

export interface RepoListing {
  repo: string;
  tree: TreeEntry[];
  /** Paths whose content in the working tree differs from main (REQ-05). */
  unmerged?: number;
}

export interface OtherArtifact {
  id: string;
  originalFilename: string;
  source: string;
}

export interface Listing {
  git: RepoListing[];
  artifacts: OtherArtifact[];
}

export interface StatusChange {
  previousStatus: string | null;
  newStatus: string | null;
  actor: string;
  changedAt: string;
}

/** The content hint of the status read: null when there is nothing to show. */
export type ContentHint =
  | null
  | { available: true; suggestedStatus: string; message: string; reasons: Record<string, unknown>[] }
  | { available: false; reason: string };

export interface DocumentStatus {
  id: string;
  documentType: string | null;
  status: string | null;
  statusHistory: StatusChange[];
  contentHint?: ContentHint;
}

/** A document's bytes and the ETag a save must send back in If-Match. */
export interface ReadDocument {
  bytes: Uint8Array;
  etag: string;
}

/** A save found the document changed since it was read; `etag` is the present one (REQ-13). */
export class SaveConflictError extends Error {
  constructor(
    public etag: string | null,
    message: string,
  ) {
    super(message);
    this.name = 'SaveConflictError';
  }
}

export type MergeResult =
  | { ok: true; result: 'merged' | 'nothing to merge'; commit?: string }
  | { ok: false; error: string; paths: string[] };

/** The statuses Core lets a person set (`SETTABLE_BY_CALLER`, REQ-10). */
export const PERSON_STATUSES = ['Draft', 'WIP', 'Ready for Audit'] as const;

/** The ladder, in its order (`STATUS_VALUES`, REQ-06). */
export const LADDER = ['Draft', 'WIP', 'Ready for Audit', 'Audited', 'In Progress', 'Delivered'] as const;

const documentPath = (ref: string) => `/api/documents/${ref.split('/').map(encodeURIComponent).join('/')}`;

/** Reads the session's person and keeps its CSRF token for the calls that change something. */
export async function readMe(): Promise<Me> {
  const body = await getJson<{ username: string; csrfToken: string }>('/api/me');
  setCsrfToken(body.csrfToken);
  return { username: body.username };
}

export function readListing(): Promise<Listing> {
  return getJson<Listing>('/api/documents');
}

export async function readDocument(ref: string): Promise<ReadDocument> {
  const response = await call(documentPath(ref));
  return { bytes: new Uint8Array(await response.arrayBuffer()), etag: response.headers.get('ETag') ?? '' };
}

/** Saves `text` over the version whose ETag is `etag`; resolves the new ETag. */
export async function saveDocument(ref: string, text: string, etag: string): Promise<string> {
  const response = await call(
    documentPath(ref),
    { method: 'PUT', headers: { 'If-Match': etag, 'Content-Type': 'application/octet-stream' }, body: new TextEncoder().encode(text) },
    [409],
  );
  const body = (await response.json()) as { etag?: string; error?: string };
  if (response.status === 409) throw new SaveConflictError(typeof body.etag === 'string' ? body.etag : null, body.error ?? 'The document changed.');
  return body.etag ?? response.headers.get('ETag') ?? '';
}

export function readStatus(id: string): Promise<DocumentStatus> {
  return getJson<DocumentStatus>(`/api/documents/${encodeURIComponent(id)}/status`);
}

/** Sets a status as the session's person; rejects with Core's refusal (ApiError) when Core refuses. */
export function setStatus(id: string, status: string): Promise<DocumentStatus> {
  return postJson<DocumentStatus>(`/api/documents/${encodeURIComponent(id)}/status`, { status });
}

/** Merge to main for one repository. A 409 is a refusal the view shows, with its paths when it has them. */
export async function mergeToMain(repo: string): Promise<MergeResult> {
  const response = await call(
    '/api/merge',
    { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ repo }) },
    [409],
  );
  const body = (await response.json()) as { result?: string; commit?: string; error?: string; paths?: unknown };
  if (response.status === 409) {
    const paths = Array.isArray(body.paths) ? body.paths.filter((p): p is string => typeof p === 'string') : [];
    return { ok: false, error: body.error ?? 'The merge was refused.', paths };
  }
  return { ok: true, result: body.result === 'merged' ? 'merged' : 'nothing to merge', commit: body.commit };
}

/** The words of any refusal, for a view to show. */
export function refusalText(e: unknown): string {
  if (e instanceof ApiError || e instanceof Error) return e.message;
  return String(e);
}
