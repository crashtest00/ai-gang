import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError, GateError } from '../platform/api';
import { refusalText } from '../platform/library';
import { readAcceptance, type Acceptance, type AcceptanceCriterion, type AcceptanceRecord } from '../platform/acceptance';
import { itemHref } from '../route';
import { isWebAddress } from './ParkedPanel';
import { button, when } from './WorkItemModal';

/** What each verdict this version knows is called. A verdict it does not know shows as itself. */
const VERDICTS: Record<string, string> = {
  pass: 'Pass',
  fail: 'Fail',
  ambiguous: 'Ambiguous',
  unverifiable: 'Unverifiable',
};

/** What each decision and outcome of a record is called. One this version does not know shows as itself. */
const DECISIONS: Record<string, string> = {
  accepted: 'Accepted',
  'accepted-with-qualification': 'Accepted with qualification',
  qualified: 'Accepted with qualification',
  rejected: 'Rejected',
  'sent-back': 'Sent back',
};

const verdictLabel = (verdict: string | null) => (verdict === null ? 'Not checked' : (VERDICTS[verdict] ?? verdict));
const decisionLabel = (decision: string) => DECISIONS[decision] ?? decision;

/** The verdicts a person checks by hand (PRD §8), so their rows stand out. */
const byHand = (verdict: string | null) => verdict === 'ambiguous' || verdict === 'unverifiable';

/** A web address as a link that opens in a new tab; any other text as text, never a link (REQ-08). */
function Address({ address, field }: { address: string; field: string }) {
  return isWebAddress(address) ? (
    <a href={address} target="_blank" rel="noopener noreferrer" className="text-primary">
      {address}
    </a>
  ) : (
    <span data-field={field}>{address}</span>
  );
}

function CriterionRow({ c }: { c: AcceptanceCriterion }) {
  const attention = byHand(c.verdict);
  return (
    <li
      data-criterion={c.position}
      data-verdict={c.verdict ?? 'none'}
      data-attention={attention ? 'true' : undefined}
      className={`flex flex-col gap-1 rounded-control border p-2 ${attention ? 'border-caution bg-surface-sunken' : 'border-border'}`}
    >
      <p className="m-0 whitespace-pre-wrap break-words">{c.criterion}</p>
      <p className="m-0 text-[13px]">
        <span className="text-muted-foreground">Verdict: </span>
        <span data-field="verdict" className="font-semibold">
          {verdictLabel(c.verdict)}
        </span>
        {attention && <span className="text-muted-foreground"> — check it by hand</span>}
      </p>
      {c.proof !== null && (
        <p data-field="proof" className="m-0 whitespace-pre-wrap break-words text-[13px]">
          {c.proof}
        </p>
      )}
      {c.needs !== null && (
        <p className="m-0 whitespace-pre-wrap break-words text-[13px]">
          <span className="text-muted-foreground">Needs: </span>
          <span data-field="needs">{c.needs}</span>
        </p>
      )}
      {c.readings !== null && c.readings.length > 0 && (
        <div className="text-[13px]">
          <p className="m-0 text-muted-foreground">Readings:</p>
          <ul data-field="readings" className="m-0 flex flex-col gap-1 pl-5">
            {c.readings.map((r, i) => (
              <li key={i} className="whitespace-pre-wrap break-words">
                {r}
              </li>
            ))}
          </ul>
        </div>
      )}
    </li>
  );
}

/** The review of a story at `in-review`: the overall verdict, the Beta deployment, the rows, and why it may not be accepted. */
function Review({ a }: { a: Acceptance }) {
  return (
    <section aria-label="Acceptance" className="flex flex-col gap-2 rounded-control border border-border p-3">
      <h3 className="score-label m-0 uppercase text-muted-foreground">Acceptance</h3>
      <ul className="m-0 flex list-none flex-col gap-1 p-0 text-[13px]">
        <li data-field="check" className="break-words">
          {a.check === null ? (
            'No verifier verdict. The record will say so.'
          ) : (
            <>
              Verifier verdict:{' '}
              <a href={itemHref(a.check.id)} className="text-primary">
                {verdictLabel(a.check.verdict)}
              </a>
              , <time dateTime={a.check.verdictAt}>{when(a.check.verdictAt)}</time>
            </>
          )}
        </li>
        <li data-field="deployment" className="break-all">
          {a.deployment === null ? (
            'No Beta deployment was found for this project.'
          ) : (
            <>
              Beta: <Address address={a.deployment.betaUrl} field="beta-url" />, revision <code>{a.deployment.revision}</code>, build{' '}
              <code>{a.deployment.build}</code>
            </>
          )}
        </li>
      </ul>
      {a.criteria.length === 0 ? (
        <p className="m-0 text-muted-foreground">The story has no acceptance criteria.</p>
      ) : (
        <ol aria-label="Criteria" className="m-0 flex list-none flex-col gap-2 p-0">
          {[...a.criteria]
            .sort((x, y) => x.position - y.position)
            .map((c) => (
              <CriterionRow key={c.position} c={c} />
            ))}
        </ol>
      )}
      {!a.canAccept && a.reason !== null && (
        <p data-field="reason" className="m-0 whitespace-pre-wrap break-words text-[13px]">
          {a.reason}
        </p>
      )}
    </section>
  );
}

function Record({ r }: { r: AcceptanceRecord }) {
  return (
    <li data-record={r.id} className="flex flex-col gap-1 rounded-control border border-border bg-surface-sunken p-2 text-[13px]">
      <p className="m-0">
        <span data-field="outcome" className="font-semibold">
          {decisionLabel(r.outcome)}
        </span>{' '}
        by <span data-field="accepted-by">{r.acceptedBy}</span>, <time dateTime={r.recordedAt}>{when(r.recordedAt)}</time>
      </p>
      <p className="m-0 text-muted-foreground">
        {r.verdict === null ? 'No verifier verdict' : <>Verifier verdict: {verdictLabel(r.verdict)}</>}
        {r.revision !== null && (
          <>
            , revision <code>{r.revision}</code>
          </>
        )}
      </p>
      <ul className="m-0 flex list-none flex-col gap-1 p-0">
        {[...r.entries]
          .sort((x, y) => x.position - y.position)
          .map((e) => (
            <li key={e.position} data-entry={e.position} className="break-words">
              <span className="whitespace-pre-wrap">{e.criterion}</span>: <span data-field="decision">{decisionLabel(e.decision)}</span>
              {e.note !== null && (
                <span className="block whitespace-pre-wrap pl-3">
                  Note: <span data-field="note">{e.note}</span>
                </span>
              )}
              {e.acceptedRisk !== null && (
                <span className="block whitespace-pre-wrap pl-3">
                  Accepted risk: <span data-field="risk">{e.acceptedRisk}</span>
                </span>
              )}
            </li>
          ))}
      </ul>
    </li>
  );
}

/** The story's past records, read-only and newest first, in every status. */
function Records({ records }: { records: AcceptanceRecord[] }) {
  const sorted = [...records].sort((x, y) => Date.parse(y.recordedAt) - Date.parse(x.recordedAt));
  return (
    <section aria-label="Acceptance records" className="flex flex-col gap-2">
      <h3 className="score-label m-0 uppercase text-muted-foreground">Acceptance records</h3>
      <ul className="m-0 flex list-none flex-col gap-2 p-0">
        {sorted.map((r) => (
          <Record key={r.id} r={r} />
        ))}
      </ul>
    </section>
  );
}

type Read = { state: 'loading' } | { state: 'ok'; acceptance: Acceptance } | { state: 'none' } | { state: 'failed'; message: string };

/**
 * A story's acceptance in the work item modal (Story Acceptance REQ-08): at `in-review` the criteria with the verifier's
 * verdicts, the overall verdict and the Beta deployment, and in every status the story's records. It has no controls yet:
 * a person accepts the story by hand. `status` is the modal's; a change of it reads the acceptance again.
 */
export function AcceptancePanel({ itemId, status }: { itemId: string; status: string }) {
  const [read, setRead] = useState<Read>({ state: 'loading' });
  const latest = useRef(0);
  const live = useRef(true);

  const load = useCallback(async () => {
    const mine = ++latest.current;
    try {
      const acceptance = await readAcceptance(itemId);
      if (live.current && mine === latest.current) setRead({ state: 'ok', acceptance });
    } catch (e) {
      if (!live.current || mine !== latest.current || e instanceof GateError) return;
      // Not a story, or a Core older than this release: there is no acceptance to show.
      if (e instanceof ApiError && e.status === 404) return setRead({ state: 'none' });
      setRead({ state: 'failed', message: refusalText(e) });
    }
  }, [itemId]);

  useEffect(() => {
    live.current = true;
    void load();
    return () => {
      live.current = false;
    };
  }, [load, status]);

  if (read.state === 'failed')
    return (
      <div className="flex items-center gap-3">
        <p role="alert" className="m-0 text-[13px] text-destructive">
          The acceptance could not be read: {read.message}
        </p>
        <button type="button" onClick={() => void load()} className={button}>
          Read again
        </button>
      </div>
    );
  if (read.state !== 'ok') return null;
  const a = read.acceptance;
  return (
    <>
      {a.status === 'in-review' && <Review a={a} />}
      {a.records.length > 0 && <Records records={a.records} />}
    </>
  );
}
