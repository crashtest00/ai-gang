import { useEffect, useState } from 'react';
import { GateError } from '../../platform/api';
import { refusalText } from '../../platform/library';
import { readLifecycle, type LifecycleStep } from '../../platform/statuses';

function List({ title, items }: { title: string; items: string[] }) {
  return (
    <div>
      <h3 className="score-ui m-0 mt-2">{title}</h3>
      {items.length === 0 ? <p className="m-0 text-muted-foreground">None.</p> : <ul className="m-0 pl-5">{items.map((i) => <li key={i}>{i}</li>)}</ul>}
    </div>
  );
}

/** The lifecycle tab (Workflow View REQ-06): the steps in order, each joined to the next; read-only. */
export function LifecycleTab() {
  const [steps, setSteps] = useState<LifecycleStep[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<number | null>(null);

  useEffect(() => {
    let live = true;
    readLifecycle().then(
      (s) => live && setSteps([...s].sort((a, b) => a.order - b.order)),
      (e) => live && !(e instanceof GateError) && setError(refusalText(e)),
    );
    return () => {
      live = false;
    };
  }, []);

  const step = steps?.find((s) => s.order === selected);
  return (
    <section aria-label="Lifecycle">
      <p className="m-0 mb-3 text-muted-foreground">The lifecycle ships with Vertair. It is shown here read-only.</p>
      {error !== null && (
        <p role="alert" className="mb-3 rounded-control border border-destructive px-3 py-2 text-destructive">
          {error}
        </p>
      )}
      {steps === null ? (
        error === null && <p className="text-muted-foreground">Loading…</p>
      ) : (
        <div className="flex gap-6">
          <ol data-testid="lifecycle-graph" className="m-0 list-none p-0">
            {steps.map((s, i) => (
              <li key={s.order} data-step={s.order}>
                {i > 0 && (
                  <div data-edge={`${steps[i - 1].order}->${s.order}`} aria-hidden="true" className="ml-8 h-5 border-l border-border" />
                )}
                <button
                  type="button"
                  aria-pressed={selected === s.order}
                  onClick={() => setSelected(s.order)}
                  className={`rounded-control border px-3 py-2 text-left ${selected === s.order ? 'border-primary' : 'border-border'}`}
                >
                  {s.label ?? `Step ${s.order}`}
                </button>
              </li>
            ))}
          </ol>
          {step !== undefined && (
            <aside aria-label="Step" className="min-w-0 flex-1 rounded-control border border-border p-3">
              <h2 className="score-subheading m-0">{step.label}</h2>
              <List title="Produces" items={step.produces} />
              <List title="Required sections" items={step.requiredSections} />
              <List title="Work" items={step.work} />
              <div>
                <h3 className="score-ui m-0 mt-2">Checks</h3>
                {step.checks.length === 0 ? (
                  <p className="m-0 text-muted-foreground">None.</p>
                ) : (
                  <ul className="m-0 pl-5">
                    {step.checks.map((c) => (
                      <li key={c.iri ?? c.label}>
                        {c.label}
                        {c.comment !== null && <span className="text-muted-foreground"> — {c.comment}</span>}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
              {step.model !== null && (
                <div>
                  <h3 className="score-ui m-0 mt-2">Model</h3>
                  <p className="m-0" data-field="model">{step.model}</p>
                </div>
              )}
            </aside>
          )}
        </div>
      )}
    </section>
  );
}
