import { useEffect, useMemo, useState } from 'react';
import { FilterPanel } from '../components/FilterPanel';
import { GateError } from '../platform/api';
import { refusalText } from '../platform/library';
import { onWorkItemChanged, parkedOf, readWorkItems, type GoverningDocument, type WorkItem } from '../platform/workItems';
import { itemHref, type Route } from '../route';
import { projectsOf, statusOrder } from './counts';
import { sidewaysScroll } from '../components/ui/sidewaysScroll';

type TasksRoute = Extract<Route, { view: 'tasks' }>;

/** The value of the "No PRD" and "No feature" choices, as the fragment writes it (Work Item Modal REQ-07). */
const NONE = 'none';

interface Choice {
  value: string;
  label: string;
}

/**
 * The choices of one governing-document filter over the given items: each different document, told apart by id and
 * sorted by label (a label two documents share shows its id), then "No ..." when an item has none.
 */
function choicesOf(items: WorkItem[], key: 'prd' | 'feature', none: string): Choice[] {
  const documents = new Map<string, GoverningDocument>();
  let unlinked = false;
  for (const item of items) {
    const document = item[key];
    if (document) documents.set(document.id, document);
    else unlinked = true;
  }
  const sorted = [...documents.values()].sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  const labels = sorted.map((d) => d.name);
  const choices = sorted.map((d) => ({ value: d.id, label: labels.filter((l) => l === d.name).length > 1 ? `${d.name} (${d.id})` : d.name }));
  return unlinked ? [...choices, { value: NONE, label: none }] : choices;
}

const matches = (item: WorkItem, key: 'prd' | 'feature', chosen: string | undefined) =>
  chosen === undefined || (chosen === NONE ? !item[key] : item[key]?.id === chosen);

function Card({ item }: { item: WorkItem }) {
  const assignee = item.assignee_user ?? item.assignee_agent_id ?? 'unassigned';
  return (
    <li>
      <a
        href={itemHref(item.id)}
        aria-label={item.display_name}
        className="block rounded-control border border-border bg-surface p-2 text-foreground no-underline hover:border-primary"
      >
        <span className="score-ui block">{item.display_name}</span>
        {parkedOf(item) !== null && (
          // Text, not color alone (REQ-09): the word says it.
          <span data-field="parked" className="mt-1 inline-block rounded-control border border-caution px-1.5 text-[12px] font-semibold text-foreground">
            Parked
          </span>
        )}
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
 * The task view (UI Core Views REQ-07): one project's work items as cards in one column per status. Its six
 * filters live in the fragment; the status, PRD and Feature filters work on the loaded items without a new read.
 */
export function TaskView({ route, go }: { route: TasksRoute; go: (next: Route) => void }) {
  const [projects, setProjects] = useState<string[] | null>(null);
  const [types, setTypes] = useState<string[]>([]);
  // The chosen project's items, unfiltered: its types, and the number of its parked items whatever the other filters are (REQ-09).
  const [projectItems, setProjectItems] = useState<WorkItem[] | null>(null);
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
    setProjectItems(null);
    readWorkItems({ project }).then(
      (rows) => {
        if (!live) return;
        setTypes([...new Set(rows.map((i) => i.type))].sort());
        setProjectItems(rows);
      },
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

  // An item that a control in the page changed, such as Resume in the modal, shows changed without a new read.
  useEffect(
    () =>
      onWorkItemChanged((changed) => {
        const replace = (rows: WorkItem[] | null) => rows && rows.map((i) => (i.id === changed.id ? { ...i, ...changed } : i));
        setBoard(replace);
        setProjectItems(replace);
      }),
    [],
  );

  // The PRD and Feature filters work on the loaded items and make no read. A value that is no choice counts as "All".
  const loaded = board ?? [];
  const prdChoices = useMemo(() => choicesOf(loaded, 'prd', 'No PRD'), [board]);
  const prd = prdChoices.some((c) => c.value === route.prd) ? route.prd : undefined;
  const underPrd = useMemo(() => loaded.filter((i) => matches(i, 'prd', prd)), [board, prd]);
  const featureChoices = useMemo(() => choicesOf(underPrd, 'feature', 'No feature'), [underPrd]);
  const feature = featureChoices.some((c) => c.value === route.feature) ? route.feature : undefined;
  const parkedOnly = route.parked === true;
  const visible = useMemo(() => underPrd.filter((i) => matches(i, 'feature', feature) && (!parkedOnly || parkedOf(i) !== null)), [underPrd, feature, parkedOnly]);
  const columns = useMemo(() => statusOrder(board ?? []), [board]);
  // The Parked filter shows parked items at any status, so it shows every column, those the Status filter hides included.
  const shown = route.status === undefined || parkedOnly ? columns : columns.filter((s) => route.status!.includes(s));
  const parkedCount = projectItems === null ? null : projectItems.filter((i) => parkedOf(i) !== null).length;
  // A filter change drops a PRD or a feature that the loaded items do not have; while they load, it is not known which those are.
  const governing = board === null ? {} : { prd, feature };
  const set = (patch: Partial<TasksRoute>) => go({ ...route, project, ...governing, ...patch });
  const setPrd = (value: string) => {
    const chosen = value === '' ? undefined : value;
    const stays = choicesOf(loaded.filter((i) => matches(i, 'prd', chosen)), 'feature', 'No feature').some((c) => c.value === route.feature);
    set({ prd: chosen, feature: stays ? route.feature : undefined });
  };
  const toggleStatus = (status: string) => {
    const current = route.status ?? columns;
    const next = current.includes(status) ? current.filter((s) => s !== status) : columns.filter((s) => s === status || current.includes(s));
    set({ status: next.length === columns.length && columns.every((s) => next.includes(s)) ? undefined : next });
  };
  // The filters set (BF-094). Project always has a value and does not count; Status counts once, when it hides a column.
  const setCount = [route.type !== undefined, prd !== undefined, feature !== undefined, route.mine, parkedOnly, shown.length !== columns.length].filter(Boolean).length;
  const ready = projects !== null && project !== undefined;

  return (
    <div className="flex h-full min-h-0 flex-col px-6 py-6">
      <FilterPanel
        title="Tasks"
        count={setCount}
        ready={ready}
        note={project}
        notices={
          <>
            {error !== null && (
              <p role="alert" className="mb-4 rounded-control border border-destructive px-3 py-2 text-destructive">
                {error}
              </p>
            )}
            {projects !== null && projects.length === 0 && <p className="text-muted-foreground">No work items.</p>}
          </>
        }
      >
        {projects !== null && project !== undefined && (
          <>
            <label className="flex flex-col gap-1">
              Project
              <select value={project} onChange={(e) => set({ project: e.target.value, type: undefined, prd: undefined, feature: undefined })} className="rounded-control border border-border bg-surface-sunken px-2 py-1">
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
            <label className="flex flex-col gap-1">
              PRD
              <select value={prd ?? ''} onChange={(e) => setPrd(e.target.value)} className="rounded-control border border-border bg-surface-sunken px-2 py-1">
                <option value="">All</option>
                {prdChoices.map((c) => (
                  <option key={c.value} value={c.value}>
                    {c.label}
                  </option>
                ))}
              </select>
            </label>
            <label className="flex flex-col gap-1">
              Feature
              <select value={feature ?? ''} onChange={(e) => set({ feature: e.target.value === '' ? undefined : e.target.value })} className="rounded-control border border-border bg-surface-sunken px-2 py-1">
                <option value="">All</option>
                {featureChoices.map((c) => (
                  <option key={c.value} value={c.value}>
                    {c.label}
                  </option>
                ))}
              </select>
            </label>
            <label className="flex items-center gap-2">
              <input type="checkbox" checked={route.mine} onChange={(e) => set({ mine: e.target.checked })} />
              Assigned to me
            </label>
            <label className="flex items-center gap-2">
              <input type="checkbox" checked={parkedOnly} onChange={(e) => set({ parked: e.target.checked || undefined })} />
              <span>
                Parked{parkedCount !== null && <span className="tabular-nums"> ({parkedCount})</span>}
              </span>
            </label>
            <fieldset disabled={parkedOnly} className="m-0 flex flex-wrap gap-x-3 gap-y-1 border-0 p-0">
              <legend className="mb-1 p-0">Status</legend>
              {parkedOnly && <p className="m-0 w-full text-[12px] text-muted-foreground">Parked shows every status.</p>}
              {columns.map((s) => (
                <label key={s} className="flex items-center gap-1 text-[13px]">
                  <input type="checkbox" checked={shown.includes(s)} onChange={() => toggleStatus(s)} />
                  {s}
                </label>
              ))}
            </fieldset>
          </>
        )}
      </FilterPanel>
      {ready && (
        <>
          {board === null ? (
            <p className="text-muted-foreground">Loading…</p>
          ) : (
            <div role="list" aria-label="Board" className={`flex min-h-0 flex-1 gap-3 ${sidewaysScroll} pb-2`}>
              {shown.map((status) => {
                const cards = visible.filter((i) => i.status === status);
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
