import { useState } from 'react';
import { PERSON_STATUSES, type DocumentStatus } from '../platform/library';

/** The recorded statuses a content hint is computed for (Definition Work Tracking REQ-13). */
const HINTED = ['Draft', 'WIP', 'Ready for Audit'];

const sentence = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/** What the status read's content hint says to show, or null for nothing (UI Core Views REQ-11). */
function hintText(status: DocumentStatus): { text: string; unavailable: boolean } | null {
  const hint = status.contentHint;
  if (hint === undefined || hint === null || status.status === null || !HINTED.includes(status.status)) return null;
  if (!hint.available) return { text: sentence(hint.reason), unavailable: true };
  return { text: hint.message, unavailable: false };
}

/**
 * A registered document's status (UI Core Views REQ-10, REQ-11): the recorded status, its history on request,
 * the three statuses a person may set, Core's refusal when it refuses, and the content hint. Nothing here
 * changes the status on account of the hint.
 */
export function StatusPanel({
  status,
  refusal,
  busy,
  onSet,
}: {
  status: DocumentStatus | null;
  refusal: string | null;
  busy: boolean;
  onSet: (status: string) => void;
}) {
  const [choice, setChoice] = useState<string>(PERSON_STATUSES[0]);
  const [historyOpen, setHistoryOpen] = useState(false);
  const hint = status === null ? null : hintText(status);
  return (
    <section aria-label="Document status" className="score-ui flex flex-col gap-2 border-b border-border px-6 py-2">
      <div className="flex flex-wrap items-center gap-3">
        <span>
          Status: <strong data-field="status">{status === null ? '…' : (status.status ?? 'No status')}</strong>
        </span>
        <label className="flex items-center gap-2">
          <span className="sr-only">New status</span>
          <select value={choice} onChange={(e) => setChoice(e.target.value)} className="rounded-control border border-border bg-surface-sunken px-2 py-0.5">
            {PERSON_STATUSES.map((s) => (
              <option key={s}>{s}</option>
            ))}
          </select>
        </label>
        <button type="button" disabled={busy || status === null} onClick={() => onSet(choice)} className="cursor-pointer rounded-control border border-border bg-transparent px-2 py-0.5 text-foreground disabled:opacity-50">
          Set status
        </button>
        <button type="button" aria-expanded={historyOpen} onClick={() => setHistoryOpen((o) => !o)} className="cursor-pointer border-0 bg-transparent p-0 text-primary underline">
          History
        </button>
      </div>
      {hint !== null && (
        <p role="status" data-hint className={`m-0 ${hint.unavailable ? 'text-muted-foreground' : 'text-caution'}`}>
          {hint.text}
        </p>
      )}
      {refusal !== null && (
        <p role="alert" className="m-0 text-destructive">
          {refusal}
        </p>
      )}
      {historyOpen && status !== null && (
        <ol aria-label="Status history" className="m-0 list-none p-0 text-[13px] text-muted-foreground">
          {status.statusHistory.length === 0 && <li>No status changes.</li>}
          {status.statusHistory.map((c, i) => (
            <li key={i}>
              {c.newStatus ?? 'No status'} — by {c.actor}, {new Date(c.changedAt).toLocaleString()}, previously {c.previousStatus ?? 'no status'}
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}
