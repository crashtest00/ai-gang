import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError, GateError } from '../platform/api';
import { refusalText } from '../platform/library';
import {
  readAcceptance,
  writeAcceptance,
  type Acceptance,
  type AcceptanceCriterion,
  type AcceptanceDecision,
  type AcceptanceRecord,
  type AcceptanceWrite,
} from '../platform/acceptance';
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

/** What a person has entered for one criterion. Nothing is chosen in advance (REQ-08). */
interface Choice {
  decision: AcceptanceDecision | null;
  /** The qualification or the reason; required for the last two decisions. */
  note: string;
  /** An accepted risk, optional, for the first two decisions only. */
  risk: string;
}

/** What a person has entered, by the criterion's text: a criterion whose text changes loses its choice, and two equal lines share one. */
type Choices = Map<string, Choice>;

const EMPTY: Choice = { decision: null, note: '', risk: '' };

/** The three choices of a row, in order (REQ-08). */
const OPTIONS: { decision: AcceptanceDecision; label: string }[] = [
  { decision: 'accepted', label: 'Accept' },
  { decision: 'accepted-with-qualification', label: 'Accept with qualification' },
  { decision: 'rejected', label: 'Reject' },
];

const needsNote = (d: AcceptanceDecision | null) => d === 'accepted-with-qualification' || d === 'rejected';
const offersRisk = (d: AcceptanceDecision | null) => d === 'accepted' || d === 'accepted-with-qualification';

/** The story's criteria texts, once each, in the order of their first row: one entry each, as the write requires (REQ-03). */
const distinctTexts = (criteria: AcceptanceCriterion[]) => [...new Set([...criteria].sort((x, y) => x.position - y.position).map((c) => c.criterion))];

/** Whether every criterion has a choice and every required text is filled. */
function complete(criteria: AcceptanceCriterion[], choices: Choices): boolean {
  return (
    criteria.length > 0 &&
    distinctTexts(criteria).every((text) => {
      const c = choices.get(text);
      return c !== undefined && c.decision !== null && (!needsNote(c.decision) || c.note.trim() !== '');
    })
  );
}

const anyRejected = (criteria: AcceptanceCriterion[], choices: Choices) => distinctTexts(criteria).some((t) => choices.get(t)?.decision === 'rejected');

/** The write for what the person entered, against the last read's values, sent as Core gave them. */
function writeOf(a: Acceptance, choices: Choices): AcceptanceWrite {
  return {
    reviewId: a.reviewId,
    checkId: a.check?.id ?? null,
    verdictAt: a.check?.verdictAt ?? null,
    deploymentId: a.deployment?.id ?? null,
    entries: distinctTexts(a.criteria).map((criterion) => {
      const c = choices.get(criterion)!;
      const decision = c.decision!;
      return {
        criterion,
        decision,
        ...(needsNote(decision) ? { note: c.note } : {}),
        ...(offersRisk(decision) && c.risk.trim() !== '' ? { acceptedRisk: c.risk } : {}),
      };
    }),
  };
}

/** The controls of one row: the three choices, and the text fields the chosen one opens. */
function RowControls({
  name,
  criterion,
  choice,
  disabled,
  onChange,
}: {
  name: string;
  criterion: AcceptanceCriterion;
  choice: Choice;
  disabled: boolean;
  onChange: (c: Choice) => void;
}) {
  const field = 'rounded-control border border-border bg-surface p-2 text-[14px]';
  return (
    <fieldset className="m-0 flex flex-col gap-2 border-0 p-0">
      <div role="radiogroup" aria-label={`Decision on criterion ${criterion.position}`} className="flex flex-wrap gap-x-4 gap-y-1 text-[13px]">
        {OPTIONS.map((o) => (
          <label key={o.decision} className="flex items-center gap-1">
            <input
              type="radio"
              name={name}
              value={o.decision}
              checked={choice.decision === o.decision}
              disabled={disabled}
              onChange={() => onChange({ ...choice, decision: o.decision })}
            />
            {o.label}
          </label>
        ))}
      </div>
      {needsNote(choice.decision) && (
        <label className="flex flex-col gap-1 text-[13px]">
          {choice.decision === 'rejected' ? 'Reason (required)' : 'Qualification (required)'}
          <textarea
            value={choice.note}
            required
            rows={2}
            disabled={disabled}
            onChange={(e) => onChange({ ...choice, note: e.target.value })}
            className={field}
          />
        </label>
      )}
      {offersRisk(choice.decision) && (
        <label className="flex flex-col gap-1 text-[13px]">
          Accepted risk (optional)
          <textarea value={choice.risk} rows={2} disabled={disabled} onChange={(e) => onChange({ ...choice, risk: e.target.value })} className={field} />
        </label>
      )}
    </fieldset>
  );
}

/** What the review's form needs from the panel; absent when the rows have no controls. */
interface Form {
  name: string;
  choices: Choices;
  sending: boolean;
  onChange: (text: string, c: Choice) => void;
  onSend: () => void;
}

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

function CriterionRow({ c, form }: { c: AcceptanceCriterion; form?: Form }) {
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
      {form !== undefined && (
        <RowControls
          name={`${form.name}-${c.position}`}
          criterion={c}
          choice={form.choices.get(c.criterion) ?? EMPTY}
          disabled={form.sending}
          onChange={(choice) => form.onChange(c.criterion, choice)}
        />
      )}
    </li>
  );
}

/** The review of a story at `in-review`: the overall verdict, the Beta deployment, the rows, and why it may not be accepted. */
function Review({ a, form, notice }: { a: Acceptance; form?: Form; notice: string | null }) {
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
              <CriterionRow key={c.position} c={c} form={form} />
            ))}
        </ol>
      )}
      {form !== undefined && (
        <div className="flex flex-wrap items-center gap-3">
          <button type="button" onClick={form.onSend} disabled={form.sending || !complete(a.criteria, form.choices)} className={button}>
            {anyRejected(a.criteria, form.choices) ? 'Send back' : 'Accept story'}
          </button>
          {form.sending && <span className="text-[12px] text-muted-foreground">Sending…</span>}
        </div>
      )}
      {notice !== null && (
        <p role="alert" className="m-0 whitespace-pre-wrap break-words text-[13px] text-destructive">
          {notice}
        </p>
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
 * verdicts, the overall verdict and the Beta deployment, with a choice in each row and one button to accept the story or send
 * it back, and in every status the story's records. `status` is the modal's; a change of it reads the acceptance again.
 * `onChanged` makes the modal read the item again and tell the view behind, after a write that may have changed it.
 */
export function AcceptancePanel({ itemId, status, onChanged }: { itemId: string; status: string; onChanged: () => void }) {
  const [read, setRead] = useState<Read>({ state: 'loading' });
  const [choices, setChoices] = useState<Choices>(() => new Map());
  const [sending, setSending] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const latest = useRef(0);
  const live = useRef(true);
  // A ref as well as the state, so that a second click before the re-render sends nothing.
  const busy = useRef(false);
  const shown = useRef(false);
  shown.current = read.state === 'ok';

  const load = useCallback(async () => {
    const mine = ++latest.current;
    try {
      const acceptance = await readAcceptance(itemId);
      if (!live.current || mine !== latest.current) return;
      setRead({ state: 'ok', acceptance });
      // A new read keeps each choice whose criterion is still there with the same text, and drops the rest.
      const texts = new Set(acceptance.criteria.map((c) => c.criterion));
      setChoices((kept) => new Map([...kept].filter(([text]) => texts.has(text))));
    } catch (e) {
      if (!live.current || mine !== latest.current || e instanceof GateError) return;
      // Not a story, or a Core older than this release: there is no acceptance to show.
      if (e instanceof ApiError && e.status === 404) return setRead({ state: 'none' });
      const message = refusalText(e);
      // A shown review stays, so that what the person entered is not lost; the failure is said beside it.
      if (shown.current) return setNotice((n) => `${n === null ? '' : `${n}\n`}The acceptance could not be read again: ${message}`);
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

  // Unmounting, as when the modal closes while a write is out, drops the answer: nothing is set on a panel that is gone.
  useEffect(() => () => void (live.current = false), []);

  const send = async () => {
    if (busy.current || read.state !== 'ok' || !complete(read.acceptance.criteria, choices)) return;
    busy.current = true;
    setSending(true);
    setNotice(null);
    const body = writeOf(read.acceptance, choices);
    try {
      await writeAcceptance(itemId, body);
      if (!live.current) return;
      setChoices(new Map());
      onChanged();
      void load();
    } catch (err) {
      if (!live.current || err instanceof GateError) return;
      // A refusal shows Core's message in place; no answer may mean the write happened or not. Either way the form is kept and
      // read again, and the next read shows which: a new record, or the story still in review with the kept form.
      setNotice(
        err instanceof ApiError
          ? refusalText(err)
          : 'No answer arrived, so the decision may or may not have been recorded. The acceptance was read again: a new record shows that it was, and the form still here shows that it was not.',
      );
      onChanged();
      void load();
    } finally {
      busy.current = false;
      if (live.current) setSending(false);
    }
  };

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
      {a.status === 'in-review' && (
        <Review
          a={a}
          notice={notice}
          form={
            a.canAccept && a.criteria.length > 0
              ? {
                  name: `acceptance-${itemId}`,
                  choices,
                  sending,
                  onChange: (text, c) => setChoices((m) => new Map(m).set(text, c)),
                  onSend: () => void send(),
                }
              : undefined
          }
        />
      )}
      {a.status !== 'in-review' && notice !== null && (
        <p role="alert" className="m-0 whitespace-pre-wrap break-words text-[13px] text-destructive">
          {notice}
        </p>
      )}
      {a.records.length > 0 && <Records records={a.records} />}
    </>
  );
}
