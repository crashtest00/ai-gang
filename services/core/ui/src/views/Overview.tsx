import { useEffect, useMemo, useState } from 'react';
import { DELIVERY_UNATTRIBUTED, isWebAddress, readActivity, unattributedDelivery, type ActivityRow } from '../platform/activity';
import { GateError } from '../platform/api';
import { readListing, refusalText, type Listing } from '../platform/library';
import { readWorkItems, type WorkItem } from '../platform/workItems';
import { formatRoute } from '../route';
import { CLOSED_STATUSES, documentCounts, statusOrder, workItemCounts } from './counts';

/** How many of a project's latest rows its card shows. */
const ACTIVITY_SHOWN = 5;

/** A project's activity read: still loading, its rows, or the refusal's text. */
type ActivityState = { rows: ActivityRow[] } | { error: string };

function when(iso: string): string {
  const d = new Date(iso);
  return iso === '' || Number.isNaN(d.getTime()) ? iso : d.toLocaleString();
}

/** An address as a link when it is http:// or https://, else as text. */
function Address({ address, children }: { address: string; children?: string }) {
  return isWebAddress(address) ? (
    <a href={address} rel="noreferrer" className="text-primary">
      {children ?? address}
    </a>
  ) : (
    <span>{address}</span>
  );
}

/** One activity row: a delivery or a late push no work item claims, in words; any other kind by its name and time alone. */
function ActivityEntry({ row }: { row: ActivityRow }) {
  const time = <time dateTime={row.occurredAt}>{when(row.occurredAt)}</time>;
  if (row.kind !== DELIVERY_UNATTRIBUTED) {
    return (
      <li data-kind={row.kind} className="score-ui">
        <span>{row.kind}</span> · {time}
      </li>
    );
  }
  const d = unattributedDelivery(row);
  const what =
    d.event === 'failure'
      ? d.failedStage === null
        ? 'A build failed'
        : `A build failed at the stage ${d.failedStage}`
      : d.event === 'deployment'
        ? 'A deployment was made'
        : d.event === 'late-push'
          ? 'A commit was pushed after its pull request merged'
          : 'A delivery event happened';
  return (
    <li data-kind={row.kind} className="score-ui rounded-control border border-border px-2 py-1">
      <p className="m-0">
        <span data-field="what">{what}</span>, and no work item claims it. {time}
      </p>
      <p className="m-0 text-muted-foreground">
        Reference: {d.reference === null ? <span>unknown</span> : <Address address={d.reference} />}
        {d.branch !== null && (
          <>
            {' · '}Branch: <span data-field="branch">{d.branch}</span>
          </>
        )}
        {d.buildUrl !== null && (
          <>
            {' · '}
            {isWebAddress(d.buildUrl) ? <Address address={d.buildUrl}>Open the build</Address> : <>Build: <Address address={d.buildUrl} /></>}
          </>
        )}
      </p>
    </li>
  );
}

/** The latest rows of one project's card, under its status counts. */
function ProjectActivity({ project, state }: { project: string; state: ActivityState | undefined }) {
  return (
    <div className="mt-4">
      <h4 className="score-ui m-0 mb-2 font-semibold">Latest activity</h4>
      {state === undefined ? (
        <p className="m-0 text-muted-foreground">Loading…</p>
      ) : 'error' in state ? (
        <p role="alert" className="m-0 rounded-control border border-destructive px-3 py-2 text-destructive">
          {state.error}
        </p>
      ) : state.rows.length === 0 ? (
        <p className="m-0 text-muted-foreground">No recent activity.</p>
      ) : (
        <ul aria-label={`${project} latest activity`} className="m-0 flex list-none flex-col gap-2 p-0">
          {state.rows.slice(0, ACTIVITY_SHOWN).map((row, i) => (
            <ActivityEntry key={`${row.id}:${i}`} row={row} />
          ))}
        </ul>
      )}
    </div>
  );
}

/** The overview (UI Core Views REQ-06): work and documents at a glance, each work count opening the task view. */
export function Overview({ username }: { username: string }) {
  const [items, setItems] = useState<WorkItem[] | null>(null);
  const [listing, setListing] = useState<Listing | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [activity, setActivity] = useState<Record<string, ActivityState>>({});

  useEffect(() => {
    let live = true;
    const failed = (e: unknown) => live && !(e instanceof GateError) && setError(refusalText(e));
    readWorkItems().then((rows) => live && setItems(rows), failed);
    readListing().then((l) => live && setListing(l), failed);
    return () => {
      live = false;
    };
  }, []);

  // The projects are the work items' own; each one's activity is read once, when they are known.
  const projectsKey = useMemo(() => (items === null ? null : JSON.stringify([...new Set(items.map((i) => i.project))].sort())), [items]);
  useEffect(() => {
    if (projectsKey === null) return;
    let live = true;
    for (const project of JSON.parse(projectsKey) as string[]) {
      const settle = (state: ActivityState) => live && setActivity((a) => ({ ...a, [project]: state }));
      readActivity(project).then(
        (rows) => settle({ rows }),
        (e: unknown) => !(e instanceof GateError) && settle({ error: refusalText(e) }),
      );
    }
    return () => {
      live = false;
    };
  }, [projectsKey]);

  return (
    <div className="mx-auto w-full max-w-[1080px] px-6 py-6">
      <h1 className="score-title m-0 mb-6">Overview</h1>
      {error !== null && (
        <p role="alert" className="mb-4 rounded-control border border-destructive px-3 py-2 text-destructive">
          {error}
        </p>
      )}
      <section aria-labelledby="overview-work" className="mb-10">
        <h2 id="overview-work" className="score-heading m-0 mb-3">
          Work items
        </h2>
        {items === null ? (
          <p className="text-muted-foreground">Loading…</p>
        ) : items.length === 0 ? (
          <p className="text-muted-foreground">No work items.</p>
        ) : (
          workItemCounts(items, username).map((p) => {
            const open = statusOrder(items.filter((i) => i.project === p.project)).filter((s) => !(CLOSED_STATUSES as readonly string[]).includes(s));
            return (
              <article key={p.project} aria-label={`Project ${p.project}`} className="mb-5 rounded-control border border-border bg-surface p-4">
                <h3 className="score-subheading m-0 mb-2">{p.project}</h3>
                <p className="m-0 mb-3">
                  <a href={formatRoute({ view: 'tasks', project: p.project, mine: true, status: open })} className="text-primary">
                    Assigned to me, open: <span data-count>{p.assignedOpen}</span>
                  </a>
                </p>
                <ul aria-label={`${p.project} by status`} className="m-0 flex list-none flex-wrap gap-2 p-0">
                  {p.byStatus.map(({ status, count }) => (
                    <li key={status}>
                      <a
                        href={formatRoute({ view: 'tasks', project: p.project, mine: false, status: [status] })}
                        className="score-ui flex gap-2 rounded-control border border-border px-2 py-1 text-foreground no-underline hover:border-primary"
                      >
                        <span>{status}</span>
                        <span data-count className="tabular-nums text-primary">
                          {count}
                        </span>
                      </a>
                    </li>
                  ))}
                </ul>
                <ProjectActivity project={p.project} state={activity[p.project]} />
              </article>
            );
          })
        )}
      </section>
      <section aria-labelledby="overview-documents">
        <h2 id="overview-documents" className="score-heading m-0 mb-3">
          Documents
        </h2>
        {listing === null ? (
          <p className="text-muted-foreground">Loading…</p>
        ) : listing.git.length === 0 ? (
          <p className="text-muted-foreground">No library repositories.</p>
        ) : (
          documentCounts(listing).map((r) => (
            <article key={r.repo} aria-label={`Repository ${r.repo}`} className="mb-5 rounded-control border border-border bg-surface p-4">
              <h3 className="score-subheading m-0 mb-2">{r.repo}</h3>
              <ul aria-label={`${r.repo} by status`} className="m-0 flex list-none flex-wrap gap-2 p-0">
                {[...r.byStatus, { status: 'No status', count: r.noStatus }].map(({ status, count }) => (
                  <li key={status} className="score-ui flex gap-2 rounded-control border border-border px-2 py-1">
                    <span>{status}</span>
                    <span data-count className="tabular-nums">
                      {count}
                    </span>
                  </li>
                ))}
              </ul>
            </article>
          ))
        )}
      </section>
    </div>
  );
}
