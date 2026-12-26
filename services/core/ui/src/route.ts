// The view and its filters live in the URL's fragment (UI Core Views REQ-01): `/#/tasks?project=alpha&type=story`.
// A reload or a shared link opens the same view, and no view adds a path.
import { useCallback, useEffect, useState } from 'react';

/** The views' own routes. */
type ViewRoute =
  | { view: 'overview' }
  | {
      view: 'tasks';
      project?: string;
      type?: string;
      /** "Assigned to me". */
      mine: boolean;
      /** The statuses whose columns show; undefined shows every column. */
      status?: string[];
      /** The PRD filter (Work Item Modal REQ-07): a document's id, or `none` for "No PRD"; undefined is "All". */
      prd?: string;
      /** The Feature filter: a document's id, or `none` for "No feature"; undefined is "All". */
      feature?: string;
      /**
       * The Parked filter (Verdict Check and Rework REQ-09): only the items with the parked marker, at any status. It is
       * not a status, so it has its own key, `parked=1`, and never reads or writes `status`, which may name a custom `parked` status.
       */
      parked?: boolean;
    }
  | { view: 'documents'; ref?: string }
  /** The ontology view (Ontology View REQ-04): the node it starts from, and the class its search is limited to (REQ-06). */
  | { view: 'graph'; node?: string; class?: string }
  /** The workflow view (Workflow View REQ-04): a project's statuses, or the lifecycle. */
  | { view: 'workflow'; project?: string; tab?: 'statuses' | 'lifecycle' }
  /** The prototype view (Prototype View REQ-02): a project's recorded beta and preview URLs. */
  | { view: 'prototypes'; project?: string }
  /** The decisions view (Decision Card REQ-03): "Assigned to me" is on unless `mine=0`; `closed` adds closed decisions. */
  | { view: 'decisions'; project?: string; mine: boolean; closed: boolean };

/**
 * Every view's fragment accepts `item`, the id of the work item whose modal shows over the view (Work Item Modal REQ-01),
 * and `search`, the submitted text whose results the search panel shows over the view (Universal Search REQ-03).
 */
export type Route = ViewRoute & { search?: string; item?: string };

export type ViewName = Route['view'];

/** The route a fragment names; a fragment that names no view opens the overview (REQ-03). */
export function parseHash(hash: string): Route {
  const route: Route = parseView(hash);
  const params = new URLSearchParams(hash.replace(/^#/, '').split('?').slice(1).join('?'));
  // A search is trimmed when it is read, so a hand-written link with white space at its ends, or only white space, works too.
  const search = params.get('search')?.trim();
  if (search !== undefined && search !== '') route.search = search;
  const item = params.get('item');
  if (item !== null && item !== '') route.item = item;
  return route;
}

function parseView(hash: string): ViewRoute {
  const body = hash.replace(/^#/, '');
  const q = body.indexOf('?');
  const path = (q < 0 ? body : body.slice(0, q)).replace(/^\/+|\/+$/g, '');
  const params = new URLSearchParams(q < 0 ? '' : body.slice(q + 1));
  const one = (key: string) => {
    const value = params.get(key);
    return value === null || value === '' ? undefined : value;
  };
  if (path === 'tasks') {
    const status = params.has('status') ? params.getAll('status').filter((s) => s !== '') : undefined;
    return { view: 'tasks', project: one('project'), type: one('type'), mine: params.get('mine') === '1', status, prd: one('prd'), feature: one('feature'), ...(params.get('parked') === '1' ? { parked: true } : {}) };
  }
  if (path === 'documents') return { view: 'documents', ref: one('ref') };
  if (path === 'graph') return { view: 'graph', node: one('node'), class: one('class') };
  if (path === 'workflow') return { view: 'workflow', project: one('project'), tab: one('tab') === 'lifecycle' ? 'lifecycle' : one('tab') === 'statuses' ? 'statuses' : undefined };
  if (path === 'prototypes') return { view: 'prototypes', project: one('project') };
  if (path === 'decisions') return { view: 'decisions', project: one('project'), mine: params.get('mine') !== '0', closed: params.get('closed') === '1' };
  return { view: 'overview' };
}

/** The fragment for a route, parameters in a fixed order. */
export function formatRoute(route: Route): string {
  const params = new URLSearchParams();
  if (route.view === 'tasks') {
    if (route.project !== undefined) params.set('project', route.project);
    if (route.type !== undefined) params.set('type', route.type);
    if (route.mine) params.set('mine', '1');
    if (route.prd !== undefined) params.set('prd', route.prd);
    if (route.feature !== undefined) params.set('feature', route.feature);
    if (route.parked) params.set('parked', '1');
    if (route.status !== undefined) {
      if (route.status.length === 0) params.append('status', '');
      for (const s of route.status) params.append('status', s);
    }
  } else if (route.view === 'documents' && route.ref !== undefined) {
    params.set('ref', route.ref);
  } else if (route.view === 'graph') {
    if (route.node !== undefined) params.set('node', route.node);
    if (route.class !== undefined) params.set('class', route.class);
  } else if (route.view === 'prototypes') {
    if (route.project !== undefined) params.set('project', route.project);
  } else if (route.view === 'workflow') {
    if (route.project !== undefined) params.set('project', route.project);
    if (route.tab !== undefined) params.set('tab', route.tab);
  } else if (route.view === 'decisions') {
    if (route.project !== undefined) params.set('project', route.project);
    if (!route.mine) params.set('mine', '0');
    if (route.closed) params.set('closed', '1');
  }
  // `search` after the view's own parameters and before `item`; an empty one is absent.
  const search = route.search?.trim();
  if (search !== undefined && search !== '') params.set('search', search);
  if (route.item !== undefined && route.item !== '') params.set('item', route.item);
  const query = params.toString();
  return `#/${route.view}${query === '' ? '' : `?${query}`}`;
}

/** The fragment that opens work item `id` over the current view: the current fragment with `item` set, `search` kept (Work Item Modal REQ-01). */
export function itemHref(id: string): string {
  return formatRoute({ ...parseHash(window.location.hash), item: id });
}

/** The current route, following the fragment; `go` changes it. */
export function useRoute(): [Route, (next: Route) => void] {
  const [route, setRoute] = useState<Route>(() => parseHash(window.location.hash));
  useEffect(() => {
    const onChange = () => setRoute(parseHash(window.location.hash));
    window.addEventListener('hashchange', onChange);
    return () => window.removeEventListener('hashchange', onChange);
  }, []);
  const go = useCallback((next: Route) => {
    const hash = formatRoute(next);
    if (window.location.hash !== hash) window.location.hash = hash;
    setRoute(parseHash(hash));
  }, []);
  return [route, go];
}
