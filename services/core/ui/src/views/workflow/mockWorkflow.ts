import type { MockApi } from '../../testing/mockApi';
import type { CustomStatus } from '../../platform/statuses';
import { LIFECYCLE_STEPS } from './lifecycleFixture';

/**
 * A stand-in for Core's workflow routes as Workflow View REQ-01 … REQ-03 state them: `GET /api/semantics/lifecycle`,
 * `GET /api/projects/<project>/statuses`, and `PUT` and `DELETE` on `.../statuses/<status>`, with their status codes,
 * bodies, refusals and the CSRF header on a write. Work item counts for a removal come from the work items the
 * mockApi was given. The view and its calls run for real; only Core is replaced.
 */
export const MINIMUM = ['proposed', 'ready', 'waiting-on-dependency', 'assigned', 'in-progress', 'needs-clarification', 'in-review', 'done', 'cancelled', 'failed'];

export interface MockWorkflowOptions {
  /** project → its declared custom statuses. */
  custom?: Record<string, CustomStatus[]>;
  /** The work items of every project, for the 409 on a removal. */
  items?: { project: string; status: string }[];
  /** Projects not in local mode, by mode name. */
  mode?: Record<string, string>;
  /** Makes the next writes answer 403, as for a person without the model permission. */
  forbidWrites?: boolean;
}

const json = (status: number, body?: unknown) => ({ status, body });

export function mockWorkflow(api: MockApi, options: MockWorkflowOptions = {}) {
  const custom = new Map(Object.entries(options.custom ?? {}).map(([p, list]) => [p, list.map((c) => ({ ...c }))]));
  const state = { forbidWrites: options.forbidWrites ?? false };
  const lifecycleReads: string[] = [];
  const sorted = (project: string) => [...(custom.get(project) ?? [])].sort((a, b) => a.status.localeCompare(b.status));

  api.on((req) => {
    const { method, path } = req;
    if (path === '/api/semantics/lifecycle' && method === 'GET') {
      lifecycleReads.push(path);
      return json(200, { steps: LIFECYCLE_STEPS });
    }
    const m = /^\/api\/projects\/([^/]+)\/statuses(?:\/([^/]+))?$/.exec(path);
    if (m === null) return undefined;
    const project = decodeURIComponent(m[1]);
    const status = m[2] === undefined ? undefined : decodeURIComponent(m[2]);
    if (status === undefined) {
      return method === 'GET' ? json(200, { minimum: MINIMUM, custom: sorted(project) }) : json(405, { error: 'method not allowed' });
    }
    if (method !== 'PUT' && method !== 'DELETE') return json(405, { error: 'method not allowed' });
    if (req.headers.get('X-CSRFToken') === null) return json(403, { error: 'CSRF token missing' });
    if (state.forbidWrites) return json(403, { error: 'You lack the permission to change a project status.' });
    const mode = options.mode?.[project];
    if (mode !== undefined) return json(409, { error: `Project ${project} is in ${mode} mode; edit its statuses in the admin.` });
    const list = custom.get(project) ?? [];
    const existing = list.find((c) => c.status === status);
    if (method === 'PUT') {
      const body = JSON.parse(String(req.body)) as Record<string, unknown>;
      const extra = Object.keys(body).filter((k) => k !== 'baseline');
      if (!/^[a-z0-9-]{1,64}$/.test(status) || MINIMUM.includes(status)) return json(400, { error: `${status} is not a valid custom status name.` });
      if (extra.length > 0) return json(400, { error: `Unexpected field: ${extra[0]}.` });
      if (typeof body.baseline !== 'string' || !MINIMUM.includes(body.baseline)) return json(400, { error: 'baseline must be one of the ten minimum statuses.' });
      if (existing === undefined) custom.set(project, [...list, { status, baseline: body.baseline }]);
      else existing.baseline = body.baseline;
      return json(existing === undefined ? 201 : 200, { status, baseline: body.baseline });
    }
    if (existing === undefined) return json(404, { error: `Project ${project} has not declared ${status}.` });
    const carrying = (options.items ?? []).filter((i) => i.project === project && i.status === status).length;
    if (carrying > 0) return json(409, { error: `${carrying} work item${carrying === 1 ? '' : 's'} of ${project} carry ${status}; move them first.` });
    custom.set(project, list.filter((c) => c.status !== status));
    // A 204 cannot be carried by mockApi's Response (it always writes a body), so the stand-in answers 200; the view ignores the body.
    return json(200, {});
  });

  return {
    state,
    lifecycleReads,
    /** The statuses Core would now list for a project. */
    customOf: sorted,
  };
}
