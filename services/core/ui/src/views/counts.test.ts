import type { Listing } from '../platform/library';
import type { WorkItem } from '../platform/workItems';
import { documentCounts, statusOrder, workItemCounts } from './counts';

const item = (id: string, project: string, status: string, assignee_user: string | null = null): WorkItem => ({
  id,
  project,
  status,
  assignee_user,
  assignee_agent_id: null,
  type: 'task',
  display_name: id,
  priority: 0,
});

test('the ten minimum statuses come first in Core order, then any other status alphabetically', () => {
  const order = statusOrder([{ status: 'zeta' }, { status: 'blocked' }, { status: 'done' }]);
  expect(order.slice(0, 10)).toEqual(['proposed', 'ready', 'waiting-on-dependency', 'assigned', 'in-progress', 'needs-clarification', 'in-review', 'done', 'cancelled', 'failed']);
  expect(order.slice(10)).toEqual(['blocked', 'zeta']);
});

test('per project: every status counted, zeros only for the ten, and the open items assigned to the person', () => {
  const items = [
    item('1', 'beta', 'ready', 'alice'),
    item('2', 'beta', 'done', 'alice'),
    item('3', 'beta', 'custom', 'bob'),
    item('4', 'alpha', 'failed', 'alice'),
    item('5', 'alpha', 'in-progress', 'alice'),
  ];
  const [alpha, beta] = workItemCounts(items, 'alice');
  expect(alpha.project).toBe('alpha');
  expect(alpha.byStatus).toHaveLength(10);
  expect(alpha.byStatus.find((s) => s.status === 'failed')?.count).toBe(1);
  expect(alpha.assignedOpen).toBe(1);
  expect(beta.byStatus.map((s) => s.status)).toContain('custom');
  expect(beta.byStatus.find((s) => s.status === 'proposed')?.count).toBe(0);
  expect(beta.assignedOpen).toBe(1);
});

test("per repository: the ladder's statuses in order, zeros included, then the registered documents with no status", () => {
  const listing: Listing = {
    git: [
      {
        repo: 'library',
        tree: [
          { name: 'a.md', type: 'file', ref: 'git/library/a.md', id: '1', documentType: 'PRD', status: 'WIP' },
          {
            name: 'strategy',
            type: 'directory',
            children: [
              { name: 'b.md', type: 'file', ref: 'git/library/strategy/b.md', id: '2', documentType: null, status: null },
              { name: 'c.md', type: 'file', ref: 'git/library/strategy/c.md', id: null },
              { name: 'd.md', type: 'file', ref: 'git/library/strategy/d.md', id: '4', documentType: 'PRD', status: 'WIP' },
            ],
          },
        ],
      },
    ],
    artifacts: [],
  };
  const [repo] = documentCounts(listing);
  expect(repo.byStatus.map((s) => s.status)).toEqual(['Draft', 'WIP', 'Ready for Audit', 'Audited', 'In Progress', 'Delivered']);
  expect(repo.byStatus.map((s) => s.count)).toEqual([0, 2, 0, 0, 0, 0]);
  expect(repo.noStatus).toBe(1);
});
