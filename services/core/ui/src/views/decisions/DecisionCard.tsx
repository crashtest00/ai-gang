import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { MarkdownView } from '../../components/MarkdownView';
import { button, Comments, when, type DecisionCardProps } from '../../components/WorkItemModal';
import { ApiError, GateError } from '../../platform/api';
import { answerDecision, decisionLabel, readDecision, type Decision, type DecisionChoice } from '../../platform/decisions';
import { refusalText } from '../../platform/library';
import { itemHref } from '../../route';
import { namedOption, ownAnswer, readOptions, withoutMarkers, type Option } from './optionsTable';

const UNREADABLE = "This decision's options table cannot be read, so it cannot be answered here.";
const HINT = 'Write what is unclear in the box first, if you can.';
const OWN_HINT = 'Write your answer in the box first.';

/** The record task's baseline statuses in which its work is still to come or under way (REQ-07). */
const WAITING = ['ready', 'assigned', 'in-progress'];

/**
 * How the description sits in the card. The editor's own padding and scroll area go, so that only the dialog scrolls,
 * and the options table takes the full width, with a narrow number column and text that wraps.
 */
const DESCRIPTION = [
  '[&_.cm-editor]:!text-[15px] [&_.cm-content]:!p-0 [&_.cm-scroller]:!overflow-visible',
  '[&_.cm-table]:!w-full [&_.cm-table]:font-sans [&_.cm-table]:text-[14px] [&_.cm-table]:leading-snug',
  '[&_.cm-table_th]:!min-w-0 [&_.cm-table_td]:!min-w-0 [&_.cm-table_td]:align-top',
  '[&_.cm-table_th]:!px-2 [&_.cm-table_td]:!px-2 sm:[&_.cm-table_th]:!px-3 sm:[&_.cm-table_td]:!px-3',
  '[&_.cm-table_tr>:first-child]:w-px [&_.cm-table_tr>:first-child]:whitespace-nowrap',
].join(' ');

/** An answer control: each option, and the own answer after them. */
const CONTROL =
  'flex w-full items-baseline gap-2 rounded-control border border-border bg-transparent px-3 py-2 text-left text-[14px] font-semibold text-foreground outline-none hover:border-primary focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50';

/** How long ago `iso` was, in words: "3 hours". A stamp that is not a time shows as written. */
export function howLong(iso: string): string {
  const minutes = Math.floor((Date.now() - Date.parse(iso)) / 60_000);
  if (Number.isNaN(minutes)) return iso;
  if (minutes < 1) return 'less than a minute';
  const [n, unit] = minutes < 60 ? [minutes, 'minute'] : minutes < 1440 ? [Math.floor(minutes / 60), 'hour'] : [Math.floor(minutes / 1440), 'day'];
  return `${n} ${unit}${n === 1 ? '' : 's'}`;
}

/** The outcome in the words of REQ-07, for the card and for the list's rows. */
export function outcomeWords(decision: Decision, options: Option[] | null, closed: boolean): string {
  if (decision.outcome === 'recorded') return 'Recorded';
  if (decision.outcome === 're-presented') return 'Re-presented';
  if (decision.outcome === 'open') return closed ? 'Closed without an answer.' : 'Waiting for an answer';
  if (decision.answer === null) return 'The record task has started without an answer';
  const named = namedOption(decision.answer.body, options);
  const own = ownAnswer(decision.answer.body) !== null;
  const taken = `Answer taken: ${own ? 'own answer' : named === null ? 'no option named' : `option ${named.option.number}`}.`;
  const { status } = decision.recordTask;
  if (WAITING.includes(status)) return `${taken} Waiting to be recorded`;
  if (status === 'done') return `${taken} No decision record was written.`;
  return `${taken} Recording has stopped`;
}

/** The answer itself: its option, author, time and reason, or the person's own words (REQ-14), and who relayed it. */
function Answer({ answer, options }: { answer: NonNullable<Decision['answer']>; options: Option[] | null }) {
  const named = namedOption(answer.body, options);
  const own = ownAnswer(answer.body);
  return (
    <div data-field="answer">
      {named !== null && (
        <p className="m-0">
          Option {named.option.number}: {named.option.whatHappens}
        </p>
      )}
      <p className="m-0 text-[13px] text-muted-foreground">
        Answered by {answer.author}, <time dateTime={answer.createdAt}>{when(answer.createdAt)}</time>
      </p>
      {answer.relayedBy !== null && <p className="m-0 text-[13px] text-muted-foreground">Answered in chat, relayed by {answer.relayedBy}</p>}
      {named === null ? (
        <p className="m-0 mt-1 whitespace-pre-wrap break-words" data-field={own === null ? undefined : 'own-answer'}>
          {own ?? answer.body}
        </p>
      ) : (
        named.reason !== '' && <p className="m-0 mt-1 whitespace-pre-wrap break-words">Reason: {named.reason}</p>
      )}
    </div>
  );
}

/** What became of the decision, from what the read supports and no more (REQ-07). */
function OutcomeDetails({ decision, options, closed, mine }: { decision: Decision; options: Option[] | null; closed: boolean; mine: boolean }) {
  const { outcome, answer, recordTask, record, rePresentedBy } = decision;
  const taken = outcome === 'answer-taken';
  const stopped = taken && !WAITING.includes(recordTask.status) && recordTask.status !== 'done';
  const named = answer === null ? null : namedOption(answer.body, options);
  // An own answer is answered; only an answer that names no option, or Need more info, brings the question back.
  const putAgain = answer !== null && ownAnswer(answer.body) === null && (named === null || named.option.needMoreInfo);
  return (
    <>
      <p className="m-0 font-semibold" data-field="outcome">
        {outcome !== 'open' || closed ? outcomeWords(decision, options, closed) : mine ? 'Waiting for your answer' : `Waiting for an answer from ${decision.assignee_user}`}
      </p>
      {taken && putAgain && recordTask.status === 'done' && <p className="m-0">Whoever asked will put the decision again.</p>}
      {stopped && answer !== null && <p className="m-0">Your answer is kept</p>}
      {record !== null && (
        <div data-field="record">
          <p className="m-0 whitespace-pre-wrap break-words">
            Option {record.chosenOptionNumber}: {record.whatHappens}
          </p>
          <p className="m-0 whitespace-pre-wrap break-words">Reason: {record.reason}</p>
          <p className="m-0 break-words text-[13px] text-muted-foreground">Decision record {record.id}</p>
        </div>
      )}
      {answer !== null && <Answer answer={answer} options={options} />}
      {taken && (
        <p className="m-0 text-[13px] text-muted-foreground">
          Record task: <span data-field="record-status">{recordTask.status}</span>, for {howLong(recordTask.statusSince)}
        </p>
      )}
      {(stopped || (taken && answer === null)) && (
        <a href={itemHref(recordTask.id)} className="self-start text-primary">
          Open the record task
        </a>
      )}
      {outcome === 're-presented' && rePresentedBy !== null && (
        <a href={itemHref(rePresentedBy)} className="self-start text-primary">
          Open the newer decision
        </a>
      )}
    </>
  );
}

/**
 * The decision card (Decision Card REQ-04 … REQ-07), inside the work item modal: the decision as it was written, one
 * button for each option while the person may answer, and one more for an own answer (REQ-14), what became of the
 * answer, and the earlier comments. A click on an option sends it at once, with the text then in the box as its reason;
 * a click on the last button sends that text as the person's own answer.
 */
export function DecisionCard({ item, username, version, onRefresh, onAnswered }: DecisionCardProps) {
  const [decision, setDecision] = useState<Decision | null>(null);
  const [readError, setReadError] = useState<string | null>(null);
  const [reason, setReason] = useState('');
  const [sending, setSending] = useState(false);
  const [refusal, setRefusal] = useState<string | null>(null);
  const live = useRef(true);
  const latest = useRef(0);
  const busy = useRef(false);
  const controls = useRef<HTMLDivElement>(null);
  const outcome = useRef<HTMLElement>(null);
  const pressed = useRef<HTMLButtonElement | null>(null);
  const hint = useId();
  const ownHint = useId();
  const { id } = item;

  const read = useCallback(async (): Promise<Decision | null> => {
    const mine = ++latest.current;
    try {
      const next = await readDecision(id);
      if (!live.current || mine !== latest.current) return null;
      setDecision(next);
      setReadError(null);
      return next;
    } catch (e) {
      if (live.current && mine === latest.current && !(e instanceof GateError)) setReadError(refusalText(e));
      return null;
    }
  }, [id]);

  useEffect(() => {
    live.current = true;
    return () => void (live.current = false);
  }, []);
  // The card reads when it opens, and again after each comment added through the modal's form.
  useEffect(() => void read(), [read, version]);

  const text = useMemo(() => withoutMarkers(decision?.description ?? ''), [decision?.description]);
  const options = useMemo(() => readOptions(text), [text]);
  const closed = item.decision === 'closed';
  const mine = decision?.assignee_user === username;
  const answerable = decision !== null && decision.outcome === 'open' && !closed && mine && options !== null;
  const blank = reason.trim() === '';
  const label = decision === null ? null : decisionLabel(decision);

  // When the controls go, the focus they held goes to the outcome, so that it stays in the modal (REQ-05).
  const wasAnswerable = useRef(false);
  useLayoutEffect(() => {
    if (wasAnswerable.current && !answerable && (document.activeElement === null || document.activeElement === document.body)) outcome.current?.focus();
    wasAnswerable.current = answerable;
  }, [answerable]);
  // When they stay after a refusal, it goes back to the option that was pressed.
  useLayoutEffect(() => {
    if (!sending && controls.current !== null && document.activeElement === controls.current) pressed.current?.focus({ preventScroll: true });
  }, [sending]);

  /** Sends one answer; an option and an own answer take this same path (REQ-06, REQ-14). */
  const answer = async (choice: DecisionChoice, control: HTMLButtonElement) => {
    if (busy.current) return;
    busy.current = true;
    pressed.current = control;
    // A browser drops the focus of a button that becomes disabled, so the group holds it until the answer arrives.
    controls.current?.focus({ preventScroll: true });
    setSending(true);
    setRefusal(null);
    try {
      const next = await answerDecision(id, choice);
      if (live.current) {
        // A read sent before the answer must not replace it.
        latest.current++;
        setDecision(next);
        setReadError(null);
      }
      onAnswered();
    } catch (e) {
      if (!live.current || e instanceof GateError) return;
      setRefusal(e instanceof ApiError ? refusalText(e) : 'No reply arrived, so your answer may not have been taken. The outcome below is what Core holds now.');
      const [next] = await Promise.all([read(), onRefresh()]);
      if (next !== null && next.outcome !== 'open') onAnswered();
    } finally {
      busy.current = false;
      if (live.current) setSending(false);
    }
  };

  const refresh = () => {
    setRefusal(null);
    void read();
    void onRefresh();
  };

  return (
    <section data-slot="decision-card" aria-label="Decision" className="flex shrink-0 flex-col gap-4">
      {decision === null && readError === null && <p className="m-0 text-muted-foreground">Loading the decision…</p>}
      {label !== null && (
        <p className="m-0 text-[13px] font-semibold text-muted-foreground" data-field="decision-number">
          {label}
        </p>
      )}
      {decision !== null && (
        <section aria-label="Description" className={DESCRIPTION}>
          <MarkdownView text={text} />
        </section>
      )}
      {decision !== null && options === null && <p className="m-0 rounded-control border border-border bg-surface-sunken p-3">{UNREADABLE}</p>}
      {answerable && (
        <div ref={controls} role="group" aria-label="Answer" tabIndex={-1} className="flex flex-col gap-3 outline-none">
          <label className="flex flex-col gap-1 text-[13px]">
            Your words: a reason for the option you choose, or your own answer
            <textarea
              value={reason}
              readOnly={sending}
              onChange={(e) => setReason(e.target.value)}
              rows={2}
              className="rounded-control border border-border bg-surface-sunken p-2 text-[14px]"
            />
          </label>
          <p className="m-0 text-[13px] text-muted-foreground">One click on an option sends your answer.</p>
          <ul className="m-0 flex list-none flex-col gap-2 p-0">
            {options.map((o) => (
              <li key={o.number}>
                <button
                  type="button"
                  data-option={o.number}
                  disabled={sending || readError !== null}
                  aria-describedby={o.needMoreInfo ? hint : undefined}
                  onClick={(e) => void answer({ option: o.number, reason }, e.currentTarget)}
                  className={CONTROL}
                >
                  <span className="shrink-0 tabular-nums">{o.number}. </span>
                  <span data-field="label" className="min-w-0 break-words">
                    {o.whatHappens}
                  </span>
                </button>
                {o.needMoreInfo && (
                  <p id={hint} className="m-0 mt-1 text-[13px] text-muted-foreground">
                    {HINT}
                  </p>
                )}
              </li>
            ))}
          </ul>
          {/* No data-option: this is no row of the table, and the option rows are counted by that attribute. */}
          <div>
            <button
              type="button"
              data-own-answer=""
              disabled={sending || readError !== null || blank}
              aria-describedby={blank ? ownHint : undefined}
              onClick={(e) => void answer({ own: reason }, e.currentTarget)}
              className={CONTROL}
            >
              None of these: send my own answer
            </button>
            {blank && (
              <p id={ownHint} className="m-0 mt-1 text-[13px] text-muted-foreground">
                {OWN_HINT}
              </p>
            )}
          </div>
        </div>
      )}
      {refusal !== null && (
        <div role="alert" className="text-destructive">
          <p className="m-0">{refusal}</p>
          {!answerable && !blank && <p className="m-0 mt-1 whitespace-pre-wrap break-words text-foreground">The text you typed: {reason}</p>}
        </div>
      )}
      {readError !== null && (
        <p role="alert" className="m-0 text-destructive">
          The decision could not be read: {readError}
        </p>
      )}
      <section ref={outcome} aria-label="Outcome" tabIndex={-1} className="flex flex-col gap-2 rounded-control border border-border bg-surface-sunken p-3">
        {decision !== null && <OutcomeDetails decision={decision} options={options} closed={closed} mine={mine} />}
        <button type="button" onClick={refresh} disabled={sending} className={`${button} self-start`}>
          Refresh
        </button>
      </section>
      {decision !== null && <Comments comments={decision.comments} title="Earlier comments" />}
    </section>
  );
}
