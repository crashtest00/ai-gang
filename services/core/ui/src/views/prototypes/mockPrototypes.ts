import type { MockApi } from '../../testing/mockApi';
import type { Prototypes } from '../../platform/prototypes';

/**
 * A stand-in for Core's `GET /api/prototypes?project=<project>` as Prototype View REQ-01 states it: the answer for the
 * project named, or two empty lists for a project with none. The view and its call run for real; only Core is replaced.
 */
export function mockPrototypes(api: MockApi, byProject: Record<string, Prototypes>) {
  api.on((req) => {
    if (!req.path.startsWith('/api/prototypes')) return undefined;
    if (req.method !== 'GET') return { status: 405, body: { error: 'method not allowed' } };
    const project = new URL(req.path, 'http://x').searchParams.get('project');
    if (project === null || project === '') return { status: 400, body: { error: 'project is required' } };
    return { status: 200, body: byProject[project] ?? { beta: [], previews: [] } };
  });
}
