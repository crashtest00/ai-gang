// The overview's and the task view's one read: GET /api/work-items (UI Core Views REQ-04).
import { getJson, postJson } from './api';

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
