import { useEffect, useState } from 'react';
import { GateError } from '../platform/api';
import { readListing, refusalText, type Listing } from '../platform/library';
import { readWorkItems, type WorkItem } from '../platform/workItems';
import { formatRoute } from '../route';
import { CLOSED_STATUSES, documentCounts, statusOrder, workItemCounts } from './counts';

/** The overview (UI Core Views REQ-06): work and documents at a glance, each work count opening the task view. */
export function Overview({ username }: { username: string }) {
  const [items, setItems] = useState<WorkItem[] | null>(null);
  const [listing, setListing] = useState<Listing | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    const failed = (e: unknown) => live && !(e instanceof GateError) && setError(refusalText(e));
    readWorkItems().then((rows) => live && setItems(rows), failed);
    readListing().then((l) => live && setListing(l), failed);
    return () => {
      live = false;
    };
  }, []);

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
