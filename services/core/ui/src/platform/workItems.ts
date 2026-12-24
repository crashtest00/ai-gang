// The overview's and the task view's one read: GET /api/work-items (UI Core Views REQ-04).
import { getJson } from './api';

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
