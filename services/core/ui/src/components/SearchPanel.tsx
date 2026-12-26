import { useEffect, useLayoutEffect, useRef, useState, type FormEvent, type KeyboardEvent, type MouseEvent, type ReactNode } from 'react';
import { ApiError, GateError } from '../platform/api';
import { refusalText } from '../platform/library';
import { searchFor, type DocumentResult, type ItemResult, type SearchAnswer, type SearchGroup } from '../platform/search';
import { formatRoute, itemHref } from '../route';
import { FOCUSABLE, button } from './WorkItemModal';

/** How long a search may take, from the submit to the whole answer, body included (REQ-08). */
export const SEARCH_TIMEOUT_MS = 12000;

/** One request to send: the text, and how many times a search has been asked for, so that the same text can be sent again. */
interface Run {
  text: string;
  n: number;
}

/** What the panel shows below its field. A 400 and a gate show nothing here: Core's reason stands beside the field, and the shell shows the gate page. */
type Shown = { state: 'idle' } | { state: 'searching' } | { state: 'done'; answer: SearchAnswer } | { state: 'timeout' } | { state: 'failed'; message: string };

/** A plain click: the panel follows it. A click with Ctrl, Cmd, Shift or Alt, or with another button, opens a new tab or a download, and changes nothing here. */
const plainClick = (e: MouseEvent) => e.button === 0 && !e.ctrlKey && !e.metaKey && !e.shiftKey && !e.altKey;

function TryAgain({ onClick }: { onClick: () => void }) {
  return (
    <button type="button" onClick={onClick} className={`${button} shrink-0`}>
      Try again
    </button>
  );
}

function Meta({ children }: { children: ReactNode }) {
  return <p className="m-0 mt-1 flex flex-wrap gap-x-3 gap-y-0.5 text-[12px] text-muted-foreground">{children}</p>;
}

function InText({ matched }: { matched: string }) {
  return matched === 'text' ? <span data-field="matched">in the text</span> : null;
}

/** One group: its heading with the total, then its results, the line for a cut list, or why it could not be searched (REQ-07, REQ-08). */
function Group<T>({ title, group, onRetry, render }: { title: string; group: SearchGroup<T>; onRetry: () => void; render: (result: T) => ReactNode }) {
  const id = `search-group-${title.replace(/\s+/g, '-').toLowerCase()}`;
  return (
    <section aria-labelledby={id} className="flex flex-col gap-2">
      <h3 id={id} className="score-label m-0 uppercase text-muted-foreground">
        {title}
        {'total' in group && (
          <>
            {' '}
            <span data-field="total" className="tabular-nums">
              {group.total}
            </span>
          </>
        )}
      </h3>
      {'error' in group ? (
        <div className="flex flex-wrap items-center gap-3">
          <p role="alert" className="m-0 text-[13px] text-destructive">
            This part could not be searched.
          </p>
          <TryAgain onClick={onRetry} />
        </div>
      ) : (
        <>
          {group.results.length > 0 && <ul className="m-0 flex list-none flex-col gap-2 p-0">{group.results.map(render)}</ul>}
          {group.total > group.results.length && (
            <p className="m-0 text-[13px] text-muted-foreground">
              Showing {group.results.length} of {group.total}. Add a word to narrow the search.
            </p>
          )}
        </>
      )}
    </section>
  );
}

const resultClass = 'min-w-0 rounded-control border border-border bg-surface-sunken p-2';
const linkClass = 'score-ui text-primary [overflow-wrap:anywhere]';
/** A value with no length limit, an external key or a project, breaks anywhere rather than widening the result. */
const longValueClass = 'min-w-0 [overflow-wrap:anywhere]';

/**
 * The search panel (Universal Search REQ-02 to REQ-04, REQ-07, REQ-08): one dialog over the current view, below the work item
 * modal. It searches when the text is submitted, never as it is typed, and for each new `search` the fragment names.
 * `covered` is true while the work item modal is open above it: the panel is then inert, ignores Escape and takes no focus.
 */
export function SearchPanel({
  search,
  covered,
  onSubmit,
  onClose,
  onDocument,
}: {
  /** The fragment's submitted text; undefined while nothing is submitted. */
  search: string | undefined;
  covered: boolean;
  /** Puts a new text in the fragment. */
  onSubmit: (text: string) => void;
  onClose: () => void;
  /** A document result is being followed in this tab. */
  onDocument: () => void;
}) {
  const [text, setText] = useState(search ?? '');
  const [run, setRun] = useState<Run | null>(null);
  const [shown, setShown] = useState<Shown>({ state: 'idle' });
  const [reason, setReason] = useState<string | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const dialog = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLInputElement>(null);

  // Each new text in the fragment, by a submit, by Back or at the start, shows in the field and is searched for.
  // Opening and closing the modal changes `item` only, so it searches nothing.
  useEffect(() => {
    if (search === undefined) return;
    setText(search);
    setRun((r) => ({ text: search, n: (r?.n ?? 0) + 1 }));
  }, [search]);

  // One request for each run. A new run, a close and an unmount cancel it, and a late answer or rejection is dropped.
  useEffect(() => {
    if (run === null) return;
    const controller = new AbortController();
    let live = true;
    setShown({ state: 'searching' });
    setReason(null);
    const timer = setTimeout(() => {
      if (!live) return;
      live = false;
      controller.abort();
      setShown({ state: 'timeout' });
    }, SEARCH_TIMEOUT_MS);
    searchFor(run.text, controller.signal).then(
      (answer) => {
        if (!live) return;
        live = false;
        clearTimeout(timer);
        setShown({ state: 'done', answer });
      },
      (e: unknown) => {
        if (!live) return;
        live = false;
        clearTimeout(timer);
        if (e instanceof GateError) return setShown({ state: 'idle' });
        if (e instanceof ApiError && e.status === 400) {
          setShown({ state: 'idle' });
          return setReason(e.message);
        }
        setShown({ state: 'failed', message: refusalText(e) });
      },
    );
    return () => {
      live = false;
      clearTimeout(timer);
      controller.abort();
    };
  }, [run]);

  const again = () => setRun((r) => (r === null ? r : { text: r.text, n: r.n + 1 }));

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const next = text.trim();
    if (next === '') return;
    // The same text changes no fragment, so it is sent again from here, and adds no history entry.
    if (next === search) setRun((r) => ({ text: next, n: (r?.n ?? 0) + 1 }));
    else onSubmit(next);
  };

  // Below the modal the panel is out of reach. A browser refuses focus inside an inert tree, so `inert` changes in a layout
  // effect, before the modal's passive cleanup gives focus back to the result that opened it.
  useLayoutEffect(() => {
    root.current?.toggleAttribute('inert', covered);
  }, [covered]);
  // The field takes the focus when the panel opens, and when the modal closes with no result to give it back to: that passive
  // cleanup runs before this effect, so focus already inside the panel stays where it is.
  useEffect(() => {
    if (covered) return;
    if (!dialog.current?.contains(document.activeElement)) field.current?.focus();
  }, [covered]);

  // Escape closes the panel, but only while it is the top layer: the modal listens on `document` too.
  useEffect(() => {
    if (covered) return;
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      e.preventDefault();
      onClose();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [covered, onClose]);

  // Tab stays inside the panel, as the view behind is inert while it is open.
  const trap = (e: KeyboardEvent) => {
    if (e.key !== 'Tab' || dialog.current === null) return;
    const items = [...dialog.current.querySelectorAll<HTMLElement>(FOCUSABLE)];
    if (items.length === 0) return;
    const first = items[0];
    const last = items[items.length - 1];
    const at = document.activeElement;
    if (e.shiftKey && (at === first || at === dialog.current)) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && at === last) {
      e.preventDefault();
      first.focus();
    }
  };

  const item = (r: ItemResult) => (
    <li key={r.id} data-result={r.id} className={resultClass}>
      <a href={itemHref(r.id)} className={linkClass}>
        {r.display_name}
      </a>
      <Meta>
        {r.external_key !== null && (
          <span data-field="external_key" className={longValueClass}>
            {r.external_key}
          </span>
        )}
        <span>
          Type: <span data-field="type">{r.type}</span>
        </span>
        <span>
          Status: <span data-field="status">{r.status}</span>
        </span>
        <span className={longValueClass}>
          Project: <span data-field="project">{r.project}</span>
        </span>
        <InText matched={r.matched} />
      </Meta>
    </li>
  );

  const doc = (r: DocumentResult) => (
    <li key={r.ref} data-result={r.ref} className={resultClass}>
      {/* No `preventDefault`: the browser follows the link, and a click that opens a new tab leaves the panel and the tray alone. */}
      <a href={formatRoute({ view: 'documents', ref: r.ref })} onClick={(e) => plainClick(e) && onDocument()} className={linkClass}>
        {r.name}
      </a>
      <Meta>
        {r.documentType !== null && (
          <span>
            Type: <span data-field="type">{r.documentType}</span>
          </span>
        )}
        {r.status !== null && (
          <span>
            Status: <span data-field="status">{r.status}</span>
          </span>
        )}
        <InText matched={r.matched} />
      </Meta>
    </li>
  );

  const answer = shown.state === 'done' ? shown.answer : null;
  const groups = answer === null ? [] : [answer.decisions, answer.workItems, answer.documents];
  const nothing = answer !== null && groups.every((g) => 'total' in g && g.total === 0);

  return (
    <div ref={root} className="fixed inset-0 z-40 flex justify-center bg-foreground/30 md:items-start md:p-6">
      <div
        ref={dialog}
        role="dialog"
        aria-modal="true"
        aria-labelledby="search-title"
        tabIndex={-1}
        onKeyDown={trap}
        className="flex h-full w-full min-w-0 flex-col gap-3 overflow-hidden bg-surface p-4 outline-none md:h-auto md:max-h-full md:max-w-[760px] md:rounded-container md:border md:border-border md:p-5 md:[box-shadow:var(--shadow-dialog)]"
      >
        <div className="flex shrink-0 items-start justify-between gap-4">
          <h2 id="search-title" className="score-title m-0">
            Search
          </h2>
          <button type="button" onClick={onClose} className={`${button} shrink-0`}>
            Close
          </button>
        </div>
        <form role="search" onSubmit={submit} className="flex shrink-0 flex-col gap-1">
          <label htmlFor="search-text" className="text-[13px]">
            Words to find
          </label>
          <div className="flex min-w-0 gap-2">
            <input
              ref={field}
              id="search-text"
              type="text"
              enterKeyHint="search"
              autoComplete="off"
              value={text}
              onChange={(e) => setText(e.target.value)}
              aria-describedby={reason === null ? undefined : 'search-reason'}
              className="h-8 min-w-0 flex-1 rounded-control border border-border bg-surface-sunken px-2 text-[14px]"
            />
            <button type="submit" className={`${button} shrink-0`}>
              Search
            </button>
          </div>
          {reason !== null && (
            <p id="search-reason" role="alert" className="m-0 text-[13px] text-destructive [overflow-wrap:anywhere]">
              {reason}
            </p>
          )}
        </form>
        <div data-testid="search-results" className="flex min-h-0 min-w-0 flex-1 flex-col gap-4 overflow-y-auto">
          {shown.state === 'searching' && (
            <p role="status" className="m-0 text-muted-foreground">
              Searching…
            </p>
          )}
          {shown.state === 'timeout' && (
            <div className="flex flex-wrap items-center gap-3">
              <p role="alert" className="m-0 text-destructive">
                No answer came within 12 seconds.
              </p>
              <TryAgain onClick={again} />
            </div>
          )}
          {shown.state === 'failed' && (
            <div className="flex flex-wrap items-center gap-3">
              <p role="alert" className="m-0 text-destructive [overflow-wrap:anywhere]">
                The search failed: {shown.message}
              </p>
              <TryAgain onClick={again} />
            </div>
          )}
          {answer !== null && (
            <>
              {nothing && <p className="m-0 text-muted-foreground">Nothing holds all of these words.</p>}
              <Group title="Decisions" group={answer.decisions} onRetry={again} render={item} />
              <Group title="Work items" group={answer.workItems} onRetry={again} render={item} />
              <Group title="Documents" group={answer.documents} onRetry={again} render={doc} />
            </>
          )}
        </div>
      </div>
    </div>
  );
}
