// What the overview and the task view count, computed in the browser from the two reads (UI Core Views REQ-06):
// Core has no summary route.
import { LADDER, type Listing, type TreeEntry } from '../platform/library';
import type { WorkItem } from '../platform/workItems';

/** Core's ten minimum statuses, in the order Core defines them (`status_vocabulary.py`). */
const MINIMUM_STATUSES = [
  'proposed',
  'ready',
  'waiting-on-dependency',
  'assigned',
  'in-progress',
  'needs-clarification',
  'in-review',
  'done',
  'cancelled',
  'failed',
] as const;

/** The statuses an "assigned to me" count leaves out (`TERMINAL_STATUSES`). */
export const CLOSED_STATUSES = ['done', 'cancelled', 'failed'] as const;

/** The ten minimum statuses first, in Core's order, then every other status present, alphabetically. */
export function statusOrder(items: readonly { status: string }[]): string[] {
  const minimum = new Set<string>(MINIMUM_STATUSES);
  const others = [...new Set(items.map((i) => i.status).filter((s) => !minimum.has(s)))].sort();
  return [...MINIMUM_STATUSES, ...others];
}

/** Projects in the answer, alphabetically. */
export function projectsOf(items: readonly WorkItem[]): string[] {
  return [...new Set(items.map((i) => i.project))].sort();
}

export interface ProjectCounts {
  project: string;
  /** One row per status in `statusOrder`, zeros included for the ten. */
  byStatus: { status: string; count: number }[];
  /** Items whose User Assignee is the person and whose status is not closed. */
  assignedOpen: number;
}

export function workItemCounts(items: readonly WorkItem[], username: string): ProjectCounts[] {
  const closed = new Set<string>(CLOSED_STATUSES);
  return projectsOf(items).map((project) => {
    const mine = items.filter((i) => i.project === project);
    return {
      project,
      byStatus: statusOrder(mine).map((status) => ({ status, count: mine.filter((i) => i.status === status).length })),
      assignedOpen: mine.filter((i) => i.assignee_user === username && !closed.has(i.status)).length,
    };
  });
}

type FileEntry = Extract<TreeEntry, { type: 'file' }>;

/** Every file entry in a tree, depth first. */
function filesOf(tree: readonly TreeEntry[]): FileEntry[] {
  return tree.flatMap((e) => (e.type === 'file' ? [e] : filesOf(e.children)));
}

export interface RepoCounts {
  repo: string;
  /** One row per ladder status, in the ladder's order, zeros included. */
  byStatus: { status: string; count: number }[];
  /** Registered documents with no status. */
  noStatus: number;
}

export function documentCounts(listing: Listing): RepoCounts[] {
  return listing.git.map(({ repo, tree }) => {
    const registered = filesOf(tree).filter((f) => f.id !== null);
    const statusOf = (f: FileEntry) => f.status ?? null;
    return {
      repo,
      byStatus: LADDER.map((status) => ({ status, count: registered.filter((f) => statusOf(f) === status).length })),
      noStatus: registered.filter((f) => statusOf(f) === null).length,
    };
  });
}
