// The workflow view's platform layer (Workflow View REQ-01 … REQ-03): a project's statuses, their writes, and Core's
// relay of the lifecycle read, all under /api/.
import { call, getJson } from './api';

export interface CustomStatus {
  status: string;
  /** One of the ten minimum statuses. */
  baseline: string;
}

/** GET /api/projects/<project>/statuses (REQ-02). */
export interface ProjectStatuses {
  minimum: string[];
  custom: CustomStatus[];
}

const statusPath = (project: string, status?: string) =>
  `/api/projects/${encodeURIComponent(project)}/statuses${status === undefined ? '' : `/${encodeURIComponent(status)}`}`;

export function readStatuses(project: string): Promise<ProjectStatuses> {
  return getJson<ProjectStatuses>(statusPath(project));
}

/** Declares a custom status or changes its baseline (REQ-03); resolves whether it was created. */
export async function putStatus(project: string, status: string, baseline: string): Promise<boolean> {
  const response = await call(statusPath(project, status), {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ baseline }),
  });
  return response.status === 201;
}

/** Removes a custom status (REQ-03). */
export async function deleteStatus(project: string, status: string): Promise<void> {
  await call(statusPath(project, status), { method: 'DELETE' });
}

/** A mechanical check at a lifecycle step, as GET /lifecycle returns it. */
export interface LifecycleCheck {
  iri: string | null;
  label: string | null;
  comment: string | null;
  invocation: string | null;
}

/** One lifecycle step, as memory-api's `GET /lifecycle` returns it (`services/memory/lifecycle/steps.py`). */
export interface LifecycleStep {
  iri: string | null;
  order: number;
  label: string | null;
  storiesPer: string;
  produces: string[];
  requiredSections: string[];
  work: string[];
  checks: LifecycleCheck[];
  model: string | null;
}

/** Core's relay of the lifecycle read (REQ-01): the bytes memory-api returns. */
export async function readLifecycle(): Promise<LifecycleStep[]> {
  return (await getJson<{ steps: LifecycleStep[] }>('/api/semantics/lifecycle')).steps;
}
