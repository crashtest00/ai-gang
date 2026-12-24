import { useCallback, useEffect, useRef, useState } from 'react';
import { GateError } from '../../platform/api';
import { refusalText } from '../../platform/library';
import { deleteStatus, putStatus, readStatuses, type ProjectStatuses } from '../../platform/statuses';
import { readWorkItems } from '../../platform/workItems';
import { formatRoute } from '../../route';

const COL = 150;
const ROW_MIN = 20;
const ROW_CUSTOM = 150;
const NODE_W = 130;
const NODE_H = 56;

interface Placed {
  status: string;
  x: number;
  y: number;
}

/** The minimum statuses in one row, in Core's order; each custom status below its baseline. */
function layout(s: ProjectStatuses): { minimum: Placed[]; custom: (Placed & { baseline: string; from: Placed })[]; width: number; height: number } {
  const minimum = s.minimum.map((status, i) => ({ status, x: i * COL, y: ROW_MIN }));
  const byName = new Map(minimum.map((m) => [m.status, m]));
  const below = new Map<string, number>();
  const custom = s.custom.map((c) => {
    const from = byName.get(c.baseline) ?? minimum[0];
    const n = below.get(from.status) ?? 0;
    below.set(from.status, n + 1);
    return { status: c.status, baseline: c.baseline, from, x: from.x, y: ROW_CUSTOM + n * 80 };
  });
  const height = Math.max(ROW_CUSTOM, ...custom.map((c) => c.y + NODE_H)) + 10;
  return { minimum, custom, width: Math.max(1, minimum.length) * COL, height };
}

/** The statuses tab (Workflow View REQ-04, REQ-05): the project's statuses as nodes, counts from the work items, and the editor. */
export function StatusesTab({ project }: { project: string }) {
  const [statuses, setStatuses] = useState<ProjectStatuses | null>(null);
  const [counts, setCounts] = useState<Record<string, number>>({});
  const [error, setError] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [baseline, setBaseline] = useState('ready');

  const generation = useRef(0);

  /** Reads the project's statuses and counts; an answer that a later read has overtaken (a quick project switch) is dropped. */
  const load = useCallback(async () => {
    const mine = ++generation.current;
    const [s, items] = await Promise.all([readStatuses(project), readWorkItems({ project })]);
    if (mine !== generation.current) return;
    const c: Record<string, number> = {};
    for (const i of items) c[i.status] = (c[i.status] ?? 0) + 1;
    setStatuses(s);
    setCounts(c);
  }, [project]);

  useEffect(() => {
    let live = true;
    setStatuses(null);
    setError(null);
    load().catch((e) => live && !(e instanceof GateError) && setError(refusalText(e)));
    return () => {
      live = false;
    };
  }, [load]);

  /** Runs one write, shows Core's refusal text when it is refused, and redraws from the read when it succeeds. */
  const write = async (act: () => Promise<unknown>) => {
    setError(null);
    try {
      await act();
      await load();
    } catch (e) {
      if (!(e instanceof GateError)) setError(refusalText(e));
    }
  };

  const placed = statuses === null ? null : layout(statuses);
  const countLink = (status: string) => formatRoute({ view: 'tasks', project, mine: false, status: [status] });

  return (
    <section aria-label="Statuses">
      <p className="m-0 mb-3 text-muted-foreground">
        No transition graph is declared. A move is checked only by the status vocabulary and Core&apos;s existing gates: a story&apos;s required fields, dependencies, the release request and the audit verdict.
      </p>
      {error !== null && (
        <p role="alert" className="mb-3 rounded-control border border-destructive px-3 py-2 text-destructive">
          {error}
        </p>
      )}
      {placed === null || statuses === null ? (
        <p className="text-muted-foreground">Loading…</p>
      ) : (
        <>
          <div data-testid="status-graph" className="relative mb-6 overflow-auto" style={{ width: placed.width, height: placed.height }}>
            <svg width={placed.width} height={placed.height} className="absolute left-0 top-0" aria-hidden="true">
              {placed.custom.map((c) => (
                <g key={c.status} data-edge={`${c.status}->${c.baseline}`}>
                  <line x1={c.x + NODE_W / 2} y1={c.y} x2={c.from.x + NODE_W / 2} y2={c.from.y + NODE_H} stroke="currentColor" />
                  <text x={c.x + NODE_W / 2 + 4} y={(c.y + c.from.y + NODE_H) / 2} fontSize="11" fill="currentColor">
                    refines
                  </text>
                </g>
              ))}
            </svg>
            {[...placed.minimum, ...placed.custom].map((n) => (
              <div
                key={n.status}
                data-node={n.status}
                data-kind={statuses.minimum.includes(n.status) ? 'minimum' : 'custom'}
                className="absolute flex flex-col items-center justify-center rounded-control border border-border bg-surface text-[12px]"
                style={{ left: n.x, top: n.y, width: NODE_W, height: NODE_H }}
              >
                <span className="score-ui">{n.status}</span>
                <a href={countLink(n.status)} aria-label={`${n.status}: ${counts[n.status] ?? 0} items`} data-field="count" className="text-primary">
                  {counts[n.status] ?? 0}
                </a>
              </div>
            ))}
          </div>
          <h2 className="score-subheading m-0 mb-2">Custom statuses</h2>
          {statuses.custom.length === 0 && <p className="text-muted-foreground">This project declares no custom status.</p>}
          <ul className="m-0 mb-4 list-none p-0">
            {statuses.custom.map((c) => (
              <li key={c.status} data-custom={c.status} className="mb-2 flex items-center gap-3">
                <span className="score-ui w-48">{c.status}</span>
                <label className="flex items-center gap-1">
                  Baseline of {c.status}
                  <select
                    aria-label={`Baseline of ${c.status}`}
                    value={c.baseline}
                    onChange={(e) => void write(() => putStatus(project, c.status, e.target.value))}
                    className="rounded-control border border-border bg-surface-sunken px-2 py-1"
                  >
                    {statuses.minimum.map((m) => (
                      <option key={m}>{m}</option>
                    ))}
                  </select>
                </label>
                <button type="button" aria-label={`Remove ${c.status}`} onClick={() => void write(() => deleteStatus(project, c.status))} className="rounded-control border border-border px-2 py-1">
                  Remove
                </button>
              </li>
            ))}
          </ul>
          <form
            aria-label="Add a custom status"
            className="score-ui flex flex-wrap items-end gap-3"
            onSubmit={(e) => {
              e.preventDefault();
              void write(async () => {
                await putStatus(project, name, baseline);
                setName('');
              });
            }}
          >
            <label className="flex flex-col gap-1">
              New status
              <input value={name} onChange={(e) => setName(e.target.value)} className="rounded-control border border-border bg-surface-sunken px-2 py-1" />
            </label>
            <label className="flex flex-col gap-1">
              Baseline
              <select value={baseline} onChange={(e) => setBaseline(e.target.value)} className="rounded-control border border-border bg-surface-sunken px-2 py-1">
                {statuses.minimum.map((m) => (
                  <option key={m}>{m}</option>
                ))}
              </select>
            </label>
            <button type="submit" className="rounded-control border border-border px-3 py-1">
              Add status
            </button>
          </form>
        </>
      )}
    </section>
  );
}
