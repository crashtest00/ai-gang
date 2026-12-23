import { formatRoute, parseHash } from './route';

test('a fragment that names no view opens the overview', () => {
  expect(parseHash('')).toEqual({ view: 'overview' });
  expect(parseHash('#/')).toEqual({ view: 'overview' });
  expect(parseHash('#/nowhere?x=1')).toEqual({ view: 'overview' });
});

test('the task view keeps its four filters in the fragment', () => {
  expect(parseHash('#/tasks?project=alpha&type=story')).toEqual({ view: 'tasks', project: 'alpha', type: 'story', mine: false, status: undefined });
  expect(parseHash('#/tasks?project=alpha&mine=1&status=ready&status=done')).toEqual({ view: 'tasks', project: 'alpha', type: undefined, mine: true, status: ['ready', 'done'] });
  // An empty status parameter means no column is chosen.
  expect(parseHash('#/tasks?status=')).toEqual({ view: 'tasks', project: undefined, type: undefined, mine: false, status: [] });
});

test('format and parse round-trip every route', () => {
  const routes = [
    { view: 'overview' as const },
    { view: 'tasks' as const, project: 'a b', type: 'task', mine: true, status: ['in-progress', 'needs-clarification'] },
    { view: 'tasks' as const, project: 'p', type: undefined, mine: false, status: [] },
    { view: 'documents' as const, ref: 'git/library/strategy/a b.md' },
  ];
  for (const r of routes) expect(parseHash(formatRoute(r))).toEqual({ ...(r.view === 'tasks' ? { type: undefined } : {}), ...r });
  expect(formatRoute({ view: 'tasks', project: 'alpha', mine: false })).toBe('#/tasks?project=alpha');
  expect(formatRoute({ view: 'documents' })).toBe('#/documents');
});
