import { useEffect, useMemo, useState } from 'react';
import { GateError } from '../platform/api';
import { refusalText } from '../platform/library';
import { readWorkItems, type WorkItem } from '../platform/workItems';
import type { Route } from '../route';
import { projectsOf, statusOrder } from './counts';

type TasksRoute = Extract<Route, { view: 'tasks' }>;

/** A work item's page in Django's admin: the board's only way to act on an item (it is read-only). */
const adminItemHref = (id: string) => `/django-admin/workitems/workitem/${encodeURIComponent(id)}/change/`;

function Card({ item }: { item: WorkItem }) {
  const assignee = item.assignee_user ?? item.assignee_agent_id ?? 'unassigned';
  return (
    <li>
      <a
        href={adminItemHref(item.id)}
        aria-label={item.display_name}
        className="block rounded-control border border-border bg-surface p-2 text-foreground no-underline hover:border-primary"
      >
        <span className="score-ui block">{item.display_name}</span>
        <span className="mt-1 flex flex-wrap gap-x-3 text-[12px] text-muted-foreground">
          <span>
            Type: <span data-field="type">{item.type}</span>
          </span>
          <span>
            Assignee: <span data-field="assignee">{assignee}</span>
          </span>
          <span>
            Priority: <span data-field="priority">{item.priority === 0 ? 'none' : item.priority}</span>
          </span>
        </span>
      </a>
    </li>
  );
}

/**
 * The task view (UI Core Views REQ-07): one project's work items as cards in one column per status. Its four
 * filters live in the fragment; the status filter hides columns without a new read.
 */
export function TaskView({ route, go }: { route: TasksRoute; go: (next: Route) => void }) {
  const [projects, setProjects] = useState<string[] | null>(null);
  const [types, setTypes] = useState<string[]>([]);
  const [board, setBoard] = useState<WorkItem[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const project = route.project ?? projects?.[0];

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

  useEffect(() => {
    if (project === undefined) return;
    let live = true;
    readWorkItems({ project }).then(
      (rows) => live && setTypes([...new Set(rows.map((i) => i.type))].sort()),
      (e) => live && !(e instanceof GateError) && setError(refusalText(e)),
    );
    return () => {
      live = false;
    };
  }, [project]);

  useEffect(() => {
    if (project === undefined) return;
    let live = true;
    setBoard(null);
    readWorkItems({ project, type: route.type, assignee: route.mine ? 'me' : undefined }).then(
      (rows) => live && setBoard(rows),
      (e) => live && !(e instanceof GateError) && setError(refusalText(e)),
    );
    return () => {
      live = false;
    };
  }, [project, route.type, route.mine]);

  const columns = useMemo(() => statusOrder(board ?? []), [board]);
  const shown = route.status === undefined ? columns : columns.filter((s) => route.status!.includes(s));
  const set = (patch: Partial<TasksRoute>) => go({ ...route, project, ...patch });
  const toggleStatus = (status: string) => {
    const current = route.status ?? columns;
    const next = current.includes(status) ? current.filter((s) => s !== status) : columns.filter((s) => s === status || current.includes(s));
    set({ status: next.length === columns.length && columns.every((s) => next.includes(s)) ? undefined : next });
  };

  return (
    <div className="flex h-full min-h-0 flex-col px-6 py-6">
      <h1 className="score-title m-0 mb-4">Tasks</h1>
      {error !== null && (
        <p role="alert" className="mb-4 rounded-control border border-destructive px-3 py-2 text-destructive">
          {error}
        </p>
      )}
      {projects !== null && projects.length === 0 && <p className="text-muted-foreground">No work items.</p>}
      {projects !== null && project !== undefined && (
        <>
          <form aria-label="Filters" className="score-ui mb-4 flex flex-wrap items-end gap-4" onSubmit={(e) => e.preventDefault()}>
            <label className="flex flex-col gap-1">
              Project
              <select value={project} onChange={(e) => set({ project: e.target.value, type: undefined })} className="rounded-control border border-border bg-surface-sunken px-2 py-1">
                {[...new Set([...projects, project])].sort().map((p) => (
                  <option key={p}>{p}</option>
                ))}
              </select>
            </label>
            <label className="flex flex-col gap-1">
              Type
              <select value={route.type ?? ''} onChange={(e) => set({ type: e.target.value === '' ? undefined : e.target.value })} className="rounded-control border border-border bg-surface-sunken px-2 py-1">
                <option value="">All</option>
                {[...new Set([...types, ...(route.type === undefined ? [] : [route.type])])].sort().map((t) => (
                  <option key={t}>{t}</option>
                ))}
              </select>
            </label>
            <label className="flex items-center gap-2">
              <input type="checkbox" checked={route.mine} onChange={(e) => set({ mine: e.target.checked })} />
              Assigned to me
            </label>
            <fieldset className="m-0 flex flex-wrap gap-x-3 gap-y-1 border-0 p-0">
              <legend className="mb-1 p-0">Status</legend>
              {columns.map((s) => (
                <label key={s} className="flex items-center gap-1 text-[13px]">
                  <input type="checkbox" checked={shown.includes(s)} onChange={() => toggleStatus(s)} />
                  {s}
                </label>
              ))}
            </fieldset>
          </form>
          {board === null ? (
            <p className="text-muted-foreground">Loading…</p>
          ) : (
            <div role="list" aria-label="Board" className="flex min-h-0 flex-1 gap-3 overflow-x-auto pb-2">
              {shown.map((status) => {
                const cards = board.filter((i) => i.status === status);
                return (
                  <section role="listitem" key={status} aria-label={`Column ${status}`} className="flex w-[240px] shrink-0 flex-col rounded-control bg-surface-sunken p-2">
                    <h2 className="score-label m-0 mb-2 flex justify-between uppercase text-muted-foreground">
                      <span>{status}</span>
                      <span className="tabular-nums">{cards.length}</span>
                    </h2>
                    <ul className="m-0 flex list-none flex-col gap-2 overflow-y-auto p-0">
                      {cards.map((item) => (
                        <Card key={item.id} item={item} />
                      ))}
                    </ul>
                  </section>
                );
              })}
            </div>
          )}
        </>
      )}
    </div>
  );
}
