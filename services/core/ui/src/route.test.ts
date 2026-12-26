import { formatRoute, itemHref, parseHash } from './route';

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

test('every view accepts item, which stands beside its own parameters and changes none of them', () => {
  expect(parseHash('#/tasks?project=alpha&type=story&item=w1')).toEqual({ view: 'tasks', project: 'alpha', type: 'story', mine: false, status: undefined, item: 'w1' });
  expect(parseHash('#/overview?item=w1')).toEqual({ view: 'overview', item: 'w1' });
  expect(parseHash('#/documents?ref=git%2Fa&item=w1')).toEqual({ view: 'documents', ref: 'git/a', item: 'w1' });
  expect(parseHash('#/graph?node=n&item=w1')).toEqual({ view: 'graph', node: 'n', class: undefined, item: 'w1' });
  expect(parseHash('#/workflow?tab=lifecycle&item=w1')).toEqual({ view: 'workflow', project: undefined, tab: 'lifecycle', item: 'w1' });
  expect(parseHash('#/prototypes?project=p&item=w1')).toEqual({ view: 'prototypes', project: 'p', item: 'w1' });
  expect(parseHash('#/decisions?item=w1')).toEqual({ view: 'decisions', project: undefined, mine: true, closed: false, item: 'w1' });
  expect(formatRoute({ view: 'tasks', project: 'alpha', mine: false, item: 'w1' })).toBe('#/tasks?project=alpha&item=w1');
  expect(formatRoute({ view: 'overview', item: 'w1' })).toBe('#/overview?item=w1');
  expect(formatRoute({ view: 'documents', ref: 'a', item: 'w1' })).toBe('#/documents?ref=a&item=w1');
});

test('an empty item counts as absent', () => {
  expect(parseHash('#/tasks?item=')).toEqual({ view: 'tasks', project: undefined, type: undefined, mine: false, status: undefined });
  expect('item' in parseHash('#/tasks?item=')).toBe(false);
  expect(formatRoute({ view: 'tasks', mine: false, item: '' })).toBe('#/tasks');
});

test('the decisions view keeps project, mine and closed; "Assigned to me" is on unless mine=0', () => {
  expect(parseHash('#/decisions')).toEqual({ view: 'decisions', project: undefined, mine: true, closed: false });
  expect(parseHash('#/decisions?project=alpha&mine=0&closed=1')).toEqual({ view: 'decisions', project: 'alpha', mine: false, closed: true });
  expect(parseHash('#/decisions?mine=1&closed=0')).toEqual({ view: 'decisions', project: undefined, mine: true, closed: false });
  expect(formatRoute({ view: 'decisions', mine: true, closed: false })).toBe('#/decisions');
  expect(formatRoute({ view: 'decisions', project: 'alpha', mine: false, closed: true })).toBe('#/decisions?project=alpha&mine=0&closed=1');
  for (const r of [{ view: 'decisions' as const, project: 'a b', mine: false, closed: true }, { view: 'decisions' as const, mine: true, closed: false, item: 'x' }]) {
    expect(parseHash(formatRoute(r))).toEqual(r);
  }
});

test('the tasks fragment carries prd and feature, a document id or none, and an empty value is "All"', () => {
  expect(parseHash('#/tasks?project=alpha&prd=p1&feature=none')).toEqual({ view: 'tasks', project: 'alpha', type: undefined, mine: false, status: undefined, prd: 'p1', feature: 'none' });
  expect(parseHash('#/tasks?prd=&feature=')).toEqual({ view: 'tasks', project: undefined, type: undefined, mine: false, status: undefined });
  expect(formatRoute({ view: 'tasks', project: 'alpha', mine: true, prd: 'p1', feature: 'f1', item: 'w' })).toBe('#/tasks?project=alpha&mine=1&prd=p1&feature=f1&item=w');
  const r = { view: 'tasks' as const, project: 'p', type: 't', mine: false, status: ['ready'], prd: 'none', feature: 'f', item: 'w' };
  expect(parseHash(formatRoute(r))).toEqual(r);
});

test('itemHref is the current fragment with item set', () => {
  window.location.hash = '#/tasks?project=alpha&type=story&mine=1';
  expect(itemHref('w1')).toBe('#/tasks?project=alpha&type=story&mine=1&item=w1');
  window.location.hash = '#/tasks?project=alpha&item=w0';
  expect(itemHref('w1')).toBe('#/tasks?project=alpha&item=w1');
});

describe('search in the fragment (Universal Search REQ-03)', () => {
  test('every view accepts search, which stands beside its own parameters and item and changes none of them', () => {
    expect(parseHash('#/tasks?project=alpha&search=backup')).toEqual({ view: 'tasks', project: 'alpha', type: undefined, mine: false, status: undefined, search: 'backup' });
    expect(parseHash('#/overview?search=a+b&item=w1')).toEqual({ view: 'overview', search: 'a b', item: 'w1' });
    // Both orders are read.
    expect(parseHash('#/documents?ref=git%2Fa&item=w1&search=x')).toEqual({ view: 'documents', ref: 'git/a', search: 'x', item: 'w1' });
    expect(parseHash('#/graph?search=x')).toEqual({ view: 'graph', node: undefined, class: undefined, search: 'x' });
    expect(parseHash('#/workflow?search=x')).toEqual({ view: 'workflow', project: undefined, tab: undefined, search: 'x' });
    expect(parseHash('#/prototypes?search=x')).toEqual({ view: 'prototypes', project: undefined, search: 'x' });
    expect(parseHash('#/decisions?mine=0&search=x')).toEqual({ view: 'decisions', project: undefined, mine: false, closed: false, search: 'x' });
  });

  test('search is written after the view\'s own parameters and before item', () => {
    expect(formatRoute({ view: 'tasks', project: 'alpha', mine: false, search: 'backup' })).toBe('#/tasks?project=alpha&search=backup');
    expect(formatRoute({ view: 'tasks', project: 'alpha', mine: true, search: 'backup', item: 'w1' })).toBe('#/tasks?project=alpha&mine=1&search=backup&item=w1');
    expect(formatRoute({ view: 'overview', search: 'two words' })).toBe('#/overview?search=two+words');
    expect(formatRoute({ view: 'documents', ref: 'a', search: 'x', item: 'w' })).toBe('#/documents?ref=a&search=x&item=w');
    const r = { view: 'decisions' as const, project: 'p', mine: false, closed: true, search: 'a&b=c #d', item: 'w' };
    expect(parseHash(formatRoute(r))).toEqual(r);
  });

  test('search is trimmed, and an empty one or one of white space only counts as absent', () => {
    expect(parseHash('#/tasks?search=%20backup%20')).toMatchObject({ search: 'backup' });
    for (const hash of ['#/tasks?search=', '#/tasks?search=%20%20', '#/tasks?search=%09%0A']) expect('search' in parseHash(hash)).toBe(false);
    expect(formatRoute({ view: 'tasks', mine: false, search: ' backup ' })).toBe('#/tasks?search=backup');
    expect(formatRoute({ view: 'tasks', mine: false, search: '' })).toBe('#/tasks');
    expect(formatRoute({ view: 'tasks', mine: false, search: '   ' })).toBe('#/tasks');
  });

  test('itemHref keeps search', () => {
    window.location.hash = '#/tasks?project=alpha&search=backup';
    expect(itemHref('w1')).toBe('#/tasks?project=alpha&search=backup&item=w1');
    window.location.hash = '#/tasks?project=alpha&search=backup&item=w0';
    expect(itemHref('w1')).toBe('#/tasks?project=alpha&search=backup&item=w1');
  });
});

test('the Parked filter has its own key, apart from a custom status named parked (Verdict Check and Rework REQ-09)', () => {
  expect(parseHash('#/tasks?project=alpha&parked=1')).toEqual({ view: 'tasks', project: 'alpha', type: undefined, mine: false, status: undefined, parked: true });
  expect(parseHash('#/tasks?project=alpha&status=parked')).not.toHaveProperty('parked');
  expect(parseHash('#/tasks?project=alpha&status=parked')).toEqual({ view: 'tasks', project: 'alpha', type: undefined, mine: false, status: ['parked'] });
  expect(parseHash('#/tasks?parked=0')).not.toHaveProperty('parked');
  expect(formatRoute({ view: 'tasks', project: 'alpha', mine: false, parked: true, status: ['parked'] })).toBe('#/tasks?project=alpha&parked=1&status=parked');
  expect(formatRoute({ view: 'tasks', project: 'alpha', mine: false, parked: false })).toBe('#/tasks?project=alpha');
  const route = parseHash('#/tasks?project=alpha&mine=1&parked=1&status=done&item=w1');
  expect(parseHash(formatRoute(route))).toEqual(route);
});
