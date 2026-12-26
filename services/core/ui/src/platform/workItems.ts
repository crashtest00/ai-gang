// The overview's and the task view's one read: GET /api/work-items (UI Core Views REQ-04).
import { call, getJson, postJson } from './api';

/** A work item as GET /api/work-items returns it (the fields the views use). */
export interface WorkItem {
  id: string;
  type: string;
  display_name: string;
  status: string;
  assignee_agent_id: string | null;
  assignee_user: string | null;
  priority: number;
  project: string;
  /** The specification and PRD that govern the item (Work Item Modal REQ-06); each is null or the document's id and label. */
  feature?: GoverningDocument | null;
  prd?: GoverningDocument | null;
  /**
   * The parked marker (Verdict Check and Rework REQ-09): null, or why the platform stopped working on the item until a person
   * acts. Core older than this release gives no field, which counts as null; `parkedOf` reads it that way.
   */
  parked?: Parked | null;
}

/** The causes this version knows. Core may send another; the UI then still shows its reason and offers Resume. */
export type ParkedCause = 'rework-exhausted' | 'no-verdict' | 'unreported-pull-request' | 'story-check';

/** The parked marker as the work-item reads give it. */
export interface Parked {
  cause: ParkedCause | (string & {});
  reason: string;
  parkedAt: string;
  /** The verification item, or null when there is none. */
  verification: { id: string; name: string } | null;
  /** The pull request's address, or null. */
  pullRequest: string | null;
}

/** The item's marker, null when it has none or when Core gives no `parked` field. */
export function parkedOf(item: WorkItem): Parked | null {
  return item.parked ?? null;
}

/** A governing document as the work-item reads name it: the artifact's id and its label. */
export interface GoverningDocument {
  id: string;
  name: string;
}

export interface WorkItemQuery {
  project?: string;
  type?: string;
  /** Only the value `me`: the session's person's items. */
  assignee?: 'me';
}

/** Reads the work items matching every parameter given; no parameter reads them all. */
export function readWorkItems(query: WorkItemQuery = {}): Promise<WorkItem[]> {
  const params = new URLSearchParams();
  if (query.project !== undefined) params.set('project', query.project);
  if (query.type !== undefined) params.set('type', query.type);
  if (query.assignee !== undefined) params.set('assignee', query.assignee);
  const search = params.toString();
  return getJson<WorkItem[]>(`/api/work-items${search === '' ? '' : `?${search}`}`);
}

/** A comment as `serialize_comment` gives it (Work Item Modal REQ-03). */
export interface WorkItemComment {
  id: string;
  work_item_id: string;
  author: string;
  body: string;
  reference_file: string | null;
  reference_function: string | null;
  source_message_id: string | null;
  /** The username that passed on an answer given in chat (Decision Card REQ-10), or null. */
  relayed_by: string | null;
  created_at: string;
}

/** One work item as GET /api/work-items/<id> returns it (Work Item Modal REQ-03). */
export interface WorkItemDetail extends WorkItem {
  /** Null when the item was written with none. */
  description: string | null;
  comments: WorkItemComment[];
  /** `open` or `closed` for a decision, null for any other item. */
  decision: 'open' | 'closed' | null;
  /** Whether a comment is accepted (REQ-05); false for an open decision and for a closed one whose record task is still proposed. */
  commentable: boolean;
}

/** Reads one work item. A 404 (an unknown or a malformed id) rejects with an ApiError of status 404. */
export function readWorkItem(id: string): Promise<WorkItemDetail> {
  return getJson<WorkItemDetail>(`/api/work-items/${encodeURIComponent(id)}`);
}

/** Writes one comment under the session's username (REQ-05); resolves the stored comment. */
export function postComment(id: string, body: string): Promise<WorkItemComment> {
  return postJson<WorkItemComment>(`/api/work-items/${encodeURIComponent(id)}/comments`, { body });
}

/**
 * Resumes a parked item (REQ-10): `POST /api/work-items/<id>/resume` with an empty body. Resolves the item as
 * `GET /api/work-items` gives it, its marker cleared. A 409 rejects with an ApiError whose message is Core's reason.
 */
export async function resumeWorkItem(id: string): Promise<WorkItem> {
  const response = await call(`/api/work-items/${encodeURIComponent(id)}/resume`, { method: 'POST' });
  return (await response.json()) as WorkItem;
}

/** The page's event for a work item that a control in the page changed, so that a view showing it shows it changed. */
const CHANGED = 'vertair:work-item-changed';

/** Tells the page that `item` changed, as `GET /api/work-items` now gives it. */
export function announceWorkItem(item: WorkItem): void {
  window.dispatchEvent(new CustomEvent<WorkItem>(CHANGED, { detail: item }));
}

/** Calls `listener` with each item announced; returns the unsubscribe. */
export function onWorkItemChanged(listener: (item: WorkItem) => void): () => void {
  const handler = (e: Event) => listener((e as CustomEvent<WorkItem>).detail);
  window.addEventListener(CHANGED, handler);
  return () => window.removeEventListener(CHANGED, handler);
}
