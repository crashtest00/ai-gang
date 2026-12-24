import { useEffect, useState } from 'react';
import { GateError } from '../../platform/api';
import { refusalText } from '../../platform/library';
import { readWorkItems } from '../../platform/workItems';
import type { Route } from '../../route';
import { projectsOf } from '../counts';
import { LifecycleTab } from './LifecycleTab';
import { StatusesTab } from './StatusesTab';

type WorkflowRoute = Extract<Route, { view: 'workflow' }>;

/** The workflow view (Workflow View REQ-04 … REQ-06): a project's statuses, and the definition lifecycle. */
export function WorkflowView({ route, go }: { route: WorkflowRoute; go: (next: Route) => void }) {
  const [projects, setProjects] = useState<string[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const project = route.project ?? projects?.[0];
  const tab = route.tab ?? 'statuses';

  useEffect(() => {
    let live = true;
    readWorkItems().then(
      (rows) => live && setProjects(projectsOf(rows)),
      (e) => live && !(e instanceof GateError) && setError(refusalText(e)),
    );
    return () => {
      live = false;
    };
  }, []);

  return (
    <div className="px-6 py-6">
      <h1 className="score-title m-0 mb-4">Workflow</h1>
      {error !== null && (
        <p role="alert" className="mb-4 rounded-control border border-destructive px-3 py-2 text-destructive">
          {error}
        </p>
      )}
      <div role="tablist" aria-label="Workflow tabs" className="score-ui mb-4 flex gap-2">
        {(['statuses', 'lifecycle'] as const).map((t) => (
          <button
            key={t}
            type="button"
            role="tab"
            aria-selected={tab === t}
            onClick={() => go({ ...route, project, tab: t })}
            className={`rounded-control border px-3 py-1 ${tab === t ? 'border-primary' : 'border-border'}`}
          >
            {t === 'statuses' ? 'Statuses' : 'Lifecycle'}
          </button>
        ))}
      </div>
      {tab === 'statuses' && (
        <>
          {projects !== null && projects.length === 0 && <p className="text-muted-foreground">No work items.</p>}
          {projects !== null && project !== undefined && (
            <>
              <label className="score-ui mb-4 flex flex-col gap-1">
                Project
                <select value={project} onChange={(e) => go({ ...route, project: e.target.value, tab })} className="w-fit rounded-control border border-border bg-surface-sunken px-2 py-1">
                  {[...new Set([...projects, project])].sort().map((p) => (
                    <option key={p}>{p}</option>
                  ))}
                </select>
              </label>
              {/* Keyed by project, so a write begun on one project cannot redraw another project's tab after a switch. */}
              <StatusesTab key={project} project={project} />
            </>
          )}
        </>
      )}
      {tab === 'lifecycle' && <LifecycleTab />}
    </div>
  );
}
