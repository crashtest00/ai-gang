import { useEffect, useState } from 'react';
import { GateError } from '../../platform/api';
import { refusalText } from '../../platform/library';
import { isWebUrl, readPrototypes, type Prototypes } from '../../platform/prototypes';
import { readWorkItems } from '../../platform/workItems';
import type { Route } from '../../route';
import { projectsOf } from '../counts';

type PrototypesRoute = Extract<Route, { view: 'prototypes' }>;

/** A work item's page in Django's admin. */
const adminItemHref = (id: string) => `/django-admin/workitems/workitem/${encodeURIComponent(id)}/change/`;

/** A recorded URL: a link that opens in a new tab when it is a web URL, plain text otherwise (REQ-02, REQ-03). */
function RecordedUrl({ value, label }: { value: string; label?: string }) {
  if (!isWebUrl(value)) return <span data-field="url">{label ?? value}</span>;
  return (
    <a href={value} target="_blank" rel="noopener noreferrer" data-field="url" className="text-primary">
      {label ?? value}
    </a>
  );
}

/** A commit shortened to seven characters; an empty or missing commit (a candidate not yet cut) shows as "—" (REQ-02). */
const short = (sha: string | null) => (sha === null || sha === '' ? '—' : sha.slice(0, 7));

function Empty() {
  return <p className="text-muted-foreground">This project has recorded none.</p>;
}

export function PrototypeView({ route, go }: { route: PrototypesRoute; go: (next: Route) => void }) {
  const [projects, setProjects] = useState<string[] | null>(null);
  const [data, setData] = useState<Prototypes | null>(null);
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
    setData(null);
    readPrototypes(project).then(
      (d) => live && setData(d),
      (e) => live && !(e instanceof GateError) && setError(refusalText(e)),
    );
    return () => {
      live = false;
    };
  }, [project]);

  return (
    <div className="px-6 py-6">
      <h1 className="score-title m-0 mb-4">Prototypes</h1>
      {error !== null && (
        <p role="alert" className="mb-4 rounded-control border border-destructive px-3 py-2 text-destructive">
          {error}
        </p>
      )}
      {projects !== null && project !== undefined && (
        <label className="score-ui mb-4 flex flex-col gap-1">
          Project
          <select value={project} onChange={(e) => go({ view: 'prototypes', project: e.target.value })} className="w-fit rounded-control border border-border bg-surface-sunken px-2 py-1">
            {[...new Set([...projects, project])].sort().map((p) => (
              <option key={p}>{p}</option>
            ))}
          </select>
        </label>
      )}
      {projects !== null && projects.length === 0 && route.project === undefined && <p className="text-muted-foreground">No work items.</p>}
      {data !== null && (
        <>
          <section aria-labelledby="proto-beta" className="mb-6">
            <h2 id="proto-beta" className="score-ui mb-2">Beta</h2>
            {data.beta.length === 0 ? (
              <Empty />
            ) : (
              <ul data-list="beta" className="m-0 flex list-none flex-col gap-2 p-0">
                {data.beta.map((b, i) => (
                  <li key={`${b.url}-${b.recordedAt}-${i}`} data-entry="beta" className="rounded-control border border-border bg-surface p-2">
                    <RecordedUrl value={b.url} />
                    <span className="mt-1 flex flex-wrap gap-x-3 text-[12px] text-muted-foreground">
                      <span>
                        Commit: <span data-field="commit">{short(b.deployedSha)}</span>
                      </span>
                      <span>
                        Time: <time data-field="time">{b.recordedAt}</time>
                      </span>
                      {b.buildUrl !== null && b.buildUrl !== '' &&
                        (isWebUrl(b.buildUrl) ? (
                          <a href={b.buildUrl} target="_blank" rel="noopener noreferrer" data-field="build" className="text-primary">
                            Build {b.buildIdentifier}
                          </a>
                        ) : (
                          <span data-field="build">
                            Build {b.buildIdentifier}: {b.buildUrl}
                          </span>
                        ))}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </section>
          <section aria-labelledby="proto-previews">
            <h2 id="proto-previews" className="score-ui mb-2">Release candidates</h2>
            {data.previews.length === 0 ? (
              <Empty />
            ) : (
              <ul data-list="previews" className="m-0 flex list-none flex-col gap-2 p-0">
                {data.previews.map((p) => (
                  <li key={`${p.id}-${p.url}`} data-entry="preview" className="rounded-control border border-border bg-surface p-2">
                    <RecordedUrl value={p.url} />
                    <span className="mt-1 flex flex-wrap gap-x-3 text-[12px] text-muted-foreground">
                      <a href={adminItemHref(p.id)} data-field="item" className="text-primary">
                        {p.display_name}
                      </a>
                      <span>
                        Status: <span data-field="status">{p.status}</span>
                      </span>
                      <span>
                        Commit: <span data-field="commit">{short(p.candidateSha)}</span>
                      </span>
                      <span>
                        Time: <time data-field="time">{p.updatedAt}</time>
                      </span>
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </>
      )}
    </div>
  );
}
