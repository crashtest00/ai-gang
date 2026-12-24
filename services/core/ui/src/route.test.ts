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
    { view: 'graph' as const, node: 'urn:vertair:artifact:0a1b#x', class: 'urn:vertair:ontology:WorkItem' },
    { view: 'graph' as const, node: undefined, class: undefined },
  ];
  for (const r of routes) expect(parseHash(formatRoute(r))).toEqual({ ...(r.view === 'tasks' ? { type: undefined } : {}), ...r });
  expect(formatRoute({ view: 'tasks', project: 'alpha', mine: false })).toBe('#/tasks?project=alpha');
  expect(formatRoute({ view: 'documents' })).toBe('#/documents');
});

test('the ontology view keeps its node and its class in the fragment', () => {
  expect(parseHash('#/graph?node=urn%3Avertair%3Awork-item%3Aw1')).toEqual({ view: 'graph', node: 'urn:vertair:work-item:w1', class: undefined });
  expect(parseHash('#/graph')).toEqual({ view: 'graph', node: undefined, class: undefined });
  expect(formatRoute({ view: 'graph', node: 'urn:vertair:work-item:w1' })).toBe('#/graph?node=urn%3Avertair%3Awork-item%3Aw1');
  expect(formatRoute({ view: 'graph' })).toBe('#/graph');
});

test('the workflow view keeps its project and its tab in the fragment', () => {
  expect(parseHash('#/workflow?project=alpha&tab=statuses')).toEqual({ view: 'workflow', project: 'alpha', tab: 'statuses' });
  expect(parseHash('#/workflow?tab=lifecycle')).toEqual({ view: 'workflow', project: undefined, tab: 'lifecycle' });
  expect(parseHash('#/workflow?tab=other')).toEqual({ view: 'workflow', project: undefined, tab: undefined });
  expect(formatRoute({ view: 'workflow', project: 'alpha', tab: 'statuses' })).toBe('#/workflow?project=alpha&tab=statuses');
  expect(formatRoute({ view: 'workflow' })).toBe('#/workflow');
});

test('the prototype view keeps its project in the fragment', () => {
  expect(parseHash('#/prototypes?project=alpha')).toEqual({ view: 'prototypes', project: 'alpha' });
  expect(parseHash('#/prototypes')).toEqual({ view: 'prototypes', project: undefined });
  expect(formatRoute({ view: 'prototypes', project: 'alpha' })).toBe('#/prototypes?project=alpha');
  expect(formatRoute({ view: 'prototypes' })).toBe('#/prototypes');
});
