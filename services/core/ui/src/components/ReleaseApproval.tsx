import { useState } from 'react';
import type { Release, ReleaseApprovalWrite, ReleaseCriterion, ReleaseEntry } from '../platform/releases';
import { itemHref } from '../route';
import { RULES } from './ReleasePanel';
import { button, when } from './WorkItemModal';

/** What each verdict this version knows is called. A verdict it does not know shows as itself. */
const VERDICTS: Record<string, string> = {
  pass: 'Pass',
  fail: 'Fail',
  ambiguous: 'Ambiguous',
  unverifiable: 'Unverifiable',
};

const verdictLabel = (verdict: string | null) => (verdict === null ? 'Not checked' : (VERDICTS[verdict] ?? verdict));

/** The two choices of a row. There is no rejection: a person who does not accept a release cancels it (Release REQ-07). */
const OPTIONS: { decision: ReleaseEntry['decision']; label: string }[] = [
  { decision: 'accepted', label: 'Accept' },
  { decision: 'accepted-with-qualification', label: 'Accept with qualification' },
];

/** What a person has entered for one criterion. Nothing is chosen or filled in advance (Verdict REQ-05). */
interface Choice {
  decision: ReleaseEntry['decision'] | null;
  note: string;
  risk: string;
}

const EMPTY: Choice = { decision: null, note: '', risk: '' };

const field = 'w-full min-w-0 rounded-control border border-border bg-surface p-2 text-[14px]';

/** The verdicts that a person looks at before the approval, so their rows stand out. */
const unsettled = (verdict: string | null) => verdict === 'fail' || verdict === 'ambiguous' || verdict === 'unverifiable';

/**
 * Why each criterion that needs an accepted risk needs one, by its text (Verdict REQ-05). When the check failed and no criterion
 * shows as failed, every criterion needs one, as in Core's rule.
 */
function risksNeeded(r: Release): Map<string, string> {
  if (r.check === null || r.check.verdict === null || r.check.verdict === 'pass') return new Map();
  const failed = r.criteria.filter((c) => c.verdict === 'fail');
  return failed.length > 0
    ? new Map(failed.map((c) => [c.criterion, 'a risk is needed, because this criterion failed']))
    : new Map(r.criteria.map((c) => [c.criterion, 'a risk is needed, because the check did not pass and its report does not say which criteria failed']));
}

function RowControls({
  name,
  criterion,
  choice,
  needed,
  disabled,
  onChange,
}: {
  name: string;
  criterion: ReleaseCriterion;
  choice: Choice;
  /** Why an accepted risk is needed, or undefined when it is optional. */
  needed: string | undefined;
  disabled: boolean;
  onChange: (c: Choice) => void;
}) {
  return (
    <fieldset className="m-0 flex min-w-0 flex-col gap-2 border-0 p-0">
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
      {choice.decision === 'accepted-with-qualification' && (
        <label className="flex flex-col gap-1 text-[13px]">
          Qualification (required)
          <textarea value={choice.note} required rows={2} disabled={disabled} onChange={(e) => onChange({ ...choice, note: e.target.value })} className={field} />
        </label>
      )}
      {(needed !== undefined || unsettled(criterion.verdict) || choice.decision !== null) && (
        <label className="flex flex-col gap-1 text-[13px]">
          {needed === undefined ? 'Accepted risk (optional)' : `Accepted risk (${needed})`}
          <textarea
            value={choice.risk}
            required={needed !== undefined}
            rows={2}
            disabled={disabled}
            onChange={(e) => onChange({ ...choice, risk: e.target.value })}
            className={field}
          />
        </label>
      )}
    </fieldset>
  );
}

/** The criterion with the verifier's verdict and proof, and what an unsettled one needs or how it can be read. */
function Finding({ c }: { c: ReleaseCriterion }) {
  return (
    <>
      <p className="m-0 whitespace-pre-wrap break-words">{c.criterion}</p>
      <p className="m-0 text-[13px]">
        <span className="text-muted-foreground">Verdict: </span>
        <span data-field="verdict" className="font-semibold">
          {verdictLabel(c.verdict)}
        </span>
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
            {c.readings.map((reading, i) => (
              <li key={i} className="whitespace-pre-wrap break-words">
                {reading}
              </li>
            ))}
          </ul>
        </div>
      )}
    </>
  );
}

/** The check's status and verdict, in one line (Verdict REQ-04). */
function CheckLine({ r }: { r: Release }) {
  const { check } = r;
  if (check === null)
    return r.criteria.length === 0 ? <>The release has no criteria, so it has no check. An approval records that there was no verdict.</> : <>Check: not started</>;
  // Core offers a second run exactly when the check has ended with no verdict, so a check in review without that offer still runs.
  const running = r.status === 'in-review' && check.verdict === null && !r.canCheck;
  return (
    <>
      Check:{' '}
      <a href={itemHref(check.id)} className="text-primary">
        {check.status}
      </a>
      {running && ', still running'}
      {check.verdict === null ? (
        !running && ', ended with no verdict'
      ) : (
        <>
          , verdict: <span data-field="overall-verdict">{verdictLabel(check.verdict)}</span>
          {check.verdictAt !== null && (
            <>
              , <time dateTime={check.verdictAt}>{when(check.verdictAt)}</time>
            </>
          )}
        </>
      )}
    </>
  );
}

/**
 * The check of a release's candidate and the approval form (Release REQ-06, REQ-07; Verdict REQ-04 to REQ-06). The form and the
 * check's second run show only when Core's `can...` value allows them. What the person typed is kept here, by the criterion's
 * text, for as long as the panel is open, so a refusal and a new read lose none of it. The panel sends, one act at a time.
 */
export function ReleaseApproval({
  release: r,
  sending,
  onApprove,
  onCheck,
}: {
  release: Release;
  sending: boolean;
  onApprove: (body: ReleaseApprovalWrite) => void;
  onCheck: (status: string) => void;
}) {
  // Null until the person types, so that the field shows the proposal or the draft as it was read.
  const [typedVersion, setTypedVersion] = useState<string | null>(null);
  const [typedNotes, setTypedNotes] = useState<string | null>(null);
  const [choices, setChoices] = useState<Map<string, Choice>>(() => new Map());

  const version = typedVersion ?? r.proposedVersion ?? '';
  const notes = typedNotes ?? r.notes ?? '';
  const needed = risksNeeded(r);
  const criteria = [...r.criteria].sort((x, y) => x.position - y.position);
  const choiceOf = (c: ReleaseCriterion) => choices.get(c.criterion) ?? EMPTY;
  const complete =
    version.trim() !== '' &&
    criteria.every((c) => {
      const { decision, note, risk } = choiceOf(c);
      return decision !== null && (decision === 'accepted' || note.trim() !== '') && (!needed.has(c.criterion) || risk.trim() !== '');
    });

  // Every value comes from the release that is on the page, as Core gave it.
  const approve = () =>
    onApprove({
      status: r.status,
      candidateSha: r.candidateSha!,
      version,
      notes,
      checkId: r.check?.id ?? null,
      verdictAt: r.check?.verdictAt ?? null,
      entries: criteria.map((c) => {
        const { decision, note, risk } = choiceOf(c);
        return {
          criterion: c.criterion,
          decision: decision!,
          ...(decision === 'accepted-with-qualification' ? { note } : {}),
          ...(risk.trim() !== '' ? { acceptedRisk: risk } : {}),
        };
      }),
    });

  return (
    <section aria-label="Check and approval" className="flex min-w-0 flex-col gap-2">
      <h4 className="m-0 text-[13px] font-semibold">Check and approval</h4>
      <p data-field="check" className="m-0 break-words text-[13px]">
        <CheckLine r={r} />
      </p>
      {criteria.length > 0 && (
        <ol aria-label="Criteria" className="m-0 flex list-none flex-col gap-2 p-0">
          {criteria.map((c) => (
            <li
              key={c.position}
              data-criterion={c.position}
              data-verdict={c.verdict ?? 'none'}
              className={`flex min-w-0 flex-col gap-1 rounded-control border p-2 ${unsettled(c.verdict) ? 'border-caution bg-surface-sunken' : 'border-border'}`}
            >
              <Finding c={c} />
              {r.canApprove && (
                <RowControls
                  name={`approval-${r.id}-${c.position}`}
                  criterion={c}
                  choice={choiceOf(c)}
                  needed={needed.get(c.criterion)}
                  disabled={sending}
                  onChange={(choice) => setChoices((m) => new Map(m).set(c.criterion, choice))}
                />
              )}
            </li>
          ))}
        </ol>
      )}
      {r.canApprove && (
        <>
          <div className="flex flex-col gap-1 text-[13px]">
            <label className="flex flex-col gap-1">
              Version to release
              <input type="text" value={version} required disabled={sending} onChange={(e) => setTypedVersion(e.target.value)} className={field} />
            </label>
            {r.proposedVersion !== null && (
              <p data-field="version-rule" className="m-0 break-words text-muted-foreground">
                Vertair proposes {r.proposedVersion}
                {r.proposalRule !== null && `. The reason: ${RULES[r.proposalRule] ?? r.proposalRule}`}. You can type another version.
              </p>
            )}
          </div>
          <label className="flex flex-col gap-1 text-[13px]">
            Release notes
            <textarea value={notes} rows={6} disabled={sending} onChange={(e) => setTypedNotes(e.target.value)} className={field} />
          </label>
        </>
      )}
      {r.status === 'in-review' && !r.canApprove && r.reason !== null && (
        <p data-field="approval-reason" className="m-0 whitespace-pre-wrap break-words text-[13px]">
          {r.reason}
        </p>
      )}
      {(r.canApprove || r.canCheck) && (
        <div className="flex flex-wrap items-center gap-3">
          {r.canCheck && r.check !== null && (
            <button type="button" onClick={() => onCheck(r.check!.status)} disabled={sending} className={button}>
              Run the check again
            </button>
          )}
          {r.canApprove && (
            <button type="button" onClick={approve} disabled={sending || !complete} className={button}>
              {r.canCheck ? 'Approve without a verdict' : 'Approve release'}
            </button>
          )}
          {sending && <span className="text-[12px] text-muted-foreground">Sending…</span>}
        </div>
      )}
    </section>
  );
}
