import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { ApiError, GateError } from '../platform/api';
import { refusalText } from '../platform/library';
import { approveRelease, cancelRelease, readRelease, requestRelease, runCheckAgain, type Release, type ReleaseItem } from '../platform/releases';
import { itemHref } from '../route';
import { isWebAddress } from './ParkedPanel';
import { ReleaseApproval } from './ReleaseApproval';
import { button, when } from './WorkItemModal';

/** Why the proposed version is what it is, in words. A rule this version does not know shows as itself. */
export const RULES: Record<string, string> = {
  declared: 'the version that the project declares',
  'first-release': 'the first release',
  major: 'a pull request declares a breaking change',
  minor: 'a story brings a new feature',
  patch: 'only repairs and small changes',
};

const NONE = 'none yet';

function Value({ label, field, children }: { label: string; field: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-0.5 sm:flex-row sm:gap-2">
      <dt className="shrink-0 font-semibold sm:w-36">{label}</dt>
      <dd data-field={field} className="m-0 min-w-0 break-words">
        {children}
      </dd>
    </div>
  );
}

/** An address, as a link that opens in a new tab only when it is an http or https URL; anything else is text. */
function Address({ href }: { href: string }) {
  return isWebAddress(href) ? (
    <a href={href} target="_blank" rel="noreferrer noopener" className="break-all text-primary">
      {href}
    </a>
  ) : (
    <span className="break-all">{href}</span>
  );
}

function Part({ title, count, note, children }: { title: string; count: number; note?: string; children: ReactNode }) {
  return (
    <section aria-label={title} className="flex flex-col gap-1">
      <h4 className="m-0 text-[13px] font-semibold">
        {title} <span data-field="count">({count})</span>
      </h4>
      {note !== undefined && count > 0 && <p className="m-0 text-[12px] text-muted-foreground">{note}</p>}
      {count === 0 ? <p className="m-0 text-[13px] text-muted-foreground">None.</p> : children}
    </section>
  );
}

function Items({ items }: { items: ReleaseItem[] }) {
  return (
    <ul className="m-0 flex list-none flex-col gap-1 p-0 text-[13px]">
      {items.map((i) => (
        <li key={i.id} data-item={i.id} className="break-words">
          <a href={itemHref(i.id)} className="text-primary">
            {i.name}
          </a>{' '}
          <span data-field="status" className="text-muted-foreground">
            ({i.status})
          </span>
        </li>
      ))}
    </ul>
  );
}

function Contents({ r }: { r: Release }) {
  const c = r.contents;
  if (c === null) return <p className="m-0 text-[13px] text-muted-foreground">The contents are recorded when the candidate is cut.</p>;
  return (
    <div className="flex flex-col gap-3">
      <Part title="Stories" count={c.stories.length} note="Each status is the one the story had at the cut.">
        <Items items={c.stories} />
      </Part>
      <Part title="Work items with no story" count={c.items.length} note="Each status is the one the item had at the cut.">
        <Items items={c.items} />
      </Part>
      <Part title="Pull requests and commits with no work item" count={c.pullRequests.length + c.commits.length}>
        <ul className="m-0 flex list-none flex-col gap-1 p-0 text-[13px]">
          {c.pullRequests.map((p) => (
            <li key={p.url} data-pull-request className="break-all">
              <Address href={p.url} /> <span className="text-muted-foreground">on {p.branch}</span>
            </li>
          ))}
          {c.commits.map((sha) => (
            <li key={sha} data-commit className="break-all">
              <code title={sha}>{sha.slice(0, 12)}</code>
            </li>
          ))}
        </ul>
      </Part>
    </div>
  );
}

type Read = { state: 'loading' } | { state: 'ok'; release: Release } | { state: 'failed'; message: string };

/**
 * The release section of the work item modal (Release REQ-01, REQ-05, REQ-06): what the release holds and where it is, and
 * the acts on it, shown only when Core's `can...` value allows them: Request and Cancel here, the approval and the check's
 * second run in `ReleaseApproval`. Each act sends the values as the panel shows them. `onChanged` makes the modal read the item again and tell the board behind.
 */
export function ReleasePanel({ itemId, status, onChanged }: { itemId: string; status: string; onChanged: () => void }) {
  const [read, setRead] = useState<Read>({ state: 'loading' });
  const [sending, setSending] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [asking, setAsking] = useState(false);
  const latest = useRef(0);
  const live = useRef(true);
  // A ref as well as the state, so that a second click before the re-render sends nothing.
  const busy = useRef(false);
  const keep = useRef<HTMLButtonElement>(null);
  const cancelButton = useRef<HTMLButtonElement>(null);
  const refocus = useRef(false);
  const shown = useRef(false);
  shown.current = read.state === 'ok';

  const load = useCallback(async () => {
    const mine = ++latest.current;
    try {
      const release = await readRelease(itemId);
      if (!live.current || mine !== latest.current) return;
      setRead({ state: 'ok', release });
    } catch (e) {
      if (!live.current || mine !== latest.current || e instanceof GateError) return;
      const message = refusalText(e);
      // A shown release stays, and the failure is said beside it, after any refusal already shown.
      if (shown.current) return setNotice((n) => `${n === null ? '' : `${n}\n`}The release could not be read again: ${message}`);
      setRead({ state: 'failed', message });
    }
  }, [itemId]);

  useEffect(() => {
    live.current = true;
    void load();
    return () => {
      live.current = false;
    };
  }, [load, status]);

  useEffect(() => () => void (live.current = false), []);

  useEffect(() => {
    if (asking) keep.current?.focus();
    else if (refocus.current) {
      refocus.current = false;
      cancelButton.current?.focus();
    }
  }, [asking]);

  const act = async (send: (shown: Release) => Promise<Release>) => {
    if (busy.current || read.state !== 'ok') return;
    busy.current = true;
    setSending(true);
    setNotice(null);
    try {
      const release = await send(read.release);
      if (!live.current) return;
      // A read that began before this answer is older than it, so it is dropped.
      latest.current++;
      setAsking(false);
      setRead({ state: 'ok', release });
      onChanged();
    } catch (err) {
      if (!live.current || err instanceof GateError) return;
      setAsking(false);
      if (err instanceof ApiError) {
        // A refusal names where the release is now; it is read again, and the sentence stays.
        setNotice(refusalText(err));
        if (err.status === 409) onChanged();
      } else {
        // No answer arrived: Core may or may not have changed the release, so the person sees it as Core has it.
        setNotice('The release may or may not have changed. It was read again.');
        onChanged();
      }
      void load();
    } finally {
      busy.current = false;
      if (live.current) setSending(false);
    }
  };

  if (read.state === 'loading') return null;
  if (read.state === 'failed')
    return (
      <div className="flex items-center gap-3">
        <p role="alert" className="m-0 text-[13px] text-destructive">
          The release could not be read: {read.message}
        </p>
        <button type="button" onClick={() => void load()} className={button}>
          Read again
        </button>
      </div>
    );

  const r = read.release;
  const proposal = r.proposedVersion !== null && r.version === null;
  return (
    <section aria-label="Release" className="flex min-w-0 flex-col gap-3 rounded-control border border-border p-3">
      <h3 className="score-label m-0 uppercase text-muted-foreground">Release</h3>
      <dl className="m-0 flex flex-col gap-1 text-[13px]">
        <Value label="Status" field="release-status">
          {r.status}
        </Value>
        <Value label="Version" field="version">
          {r.version ?? NONE}
        </Value>
        {proposal && (
          <Value label="Proposed version" field="proposed-version">
            {r.proposedVersion}
            {r.proposalRule !== null && <span data-field="proposal-rule">, because of {RULES[r.proposalRule] ?? r.proposalRule}</span>}
          </Value>
        )}
        <Value label="Candidate" field="candidate">
          {r.candidateSha === null ? NONE : <code className="break-all">{r.candidateSha}</code>}
        </Value>
        <Value label="Build" field="build">
          {r.buildIdentifier ?? NONE}
        </Value>
        <Value label="Preview address" field="preview">
          {r.previewUrl === null ? NONE : <Address href={r.previewUrl} />}
        </Value>
        <Value label="Notes" field="notes">
          {r.notes === null || r.notes.trim() === '' ? NONE : <span className="whitespace-pre-wrap">{r.notes}</span>}
        </Value>
        <Value label="Merge commit" field="merge">
          {r.mergeSha === null ? NONE : <code className="break-all">{r.mergeSha}</code>}
        </Value>
        <Value label="Deployed" field="deployed">
          {r.deployedAt === null ? NONE : <time dateTime={r.deployedAt}>{when(r.deployedAt)}</time>}
        </Value>
        <Value label="Tag" field="tag">
          {r.tag ?? NONE}
        </Value>
      </dl>
      <Contents r={r} />
      {!r.recorded && r.reason !== null && (
        <p data-field="reason" className="m-0 break-words text-[13px] text-muted-foreground">
          {r.reason}
        </p>
      )}
      {r.recorded && r.candidateSha !== null && (
        <ReleaseApproval
          release={r}
          sending={sending}
          onApprove={(body) => void act(() => approveRelease(itemId, body))}
          onCheck={(status) => void act(() => runCheckAgain(itemId, status))}
        />
      )}
      {(r.canRequest || r.canCancel) && !asking && (
        <div className="flex flex-wrap items-center gap-3">
          {r.canRequest && (
            <button type="button" onClick={() => void act((shown) => requestRelease(itemId, shown.status))} disabled={sending} className={button}>
              Request release
            </button>
          )}
          {r.canCancel && (
            <button ref={cancelButton} type="button" onClick={() => setAsking(true)} disabled={sending} className={button}>
              Cancel release
            </button>
          )}
        </div>
      )}
      {asking && (
        <div role="group" aria-label="Cancel the release" className="flex flex-col gap-2 rounded-control border border-caution p-2">
          <p className="m-0 text-[13px]">Cancel this release? It cannot be approved afterwards.</p>
          <div className="flex flex-wrap items-center gap-3">
            <button type="button" onClick={() => void act((shown) => cancelRelease(itemId, shown.status))} disabled={sending} className={button}>
              Yes, cancel it
            </button>
            <button
              ref={keep}
              type="button"
              onClick={() => {
                refocus.current = true;
                setAsking(false);
              }}
              disabled={sending}
              className={button}
            >
              Keep it
            </button>
          </div>
        </div>
      )}
      {notice !== null && (
        <p role="alert" className="m-0 whitespace-pre-wrap break-words text-[13px] text-destructive">
          {notice}
        </p>
      )}
    </section>
  );
}
