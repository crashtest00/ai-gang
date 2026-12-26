import { useEffect, useRef, useState } from 'react';
import { ApiError, GateError } from '../platform/api';
import { refusalText } from '../platform/library';
import { resumeWorkItem, type Parked, type WorkItem } from '../platform/workItems';
import { itemHref } from '../route';
import { button, when } from './WorkItemModal';

/** What each cause this version knows is called. A cause it does not know shows as itself. */
const CAUSES: Record<string, string> = {
  'rework-exhausted': 'Rework rounds used up',
  'no-verdict': 'No verdict was given',
  'unreported-pull-request': 'Pull request not reported',
  'story-check': 'Story check',
};

/** Whether `address` is an http or https URL, the only kind the pull request link opens (REQ-09). */
export function isWebAddress(address: string): boolean {
  try {
    const url = new URL(address);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}

/**
 * The parked marker in the work item modal (Verdict Check and Rework REQ-09, REQ-10): the reason, the time, the pull request
 * and the verification, and one Resume control, except for a story parked by Story Gate, which shows the ways it continues.
 * `onResumed` gets the item Core answered with; `onRefused` gets the reason shown and makes the modal read the item again, which
 * keeps showing that reason if the read finds the marker gone.
 */
export function ParkedPanel({
  itemId,
  parked,
  onResumed,
  onRefused,
}: {
  itemId: string;
  parked: Parked;
  onResumed: (item: WorkItem) => void;
  onRefused: (reason: string) => void;
}) {
  const [sending, setSending] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const live = useRef(true);
  // A ref as well as the state, so that a second click before the re-render sends nothing.
  const busy = useRef(false);
  useEffect(() => () => void (live.current = false), []);

  const storyGate = parked.cause === 'story-check';

  const resume = async () => {
    if (busy.current) return;
    busy.current = true;
    setSending(true);
    setNotice(null);
    try {
      const item = await resumeWorkItem(itemId);
      if (live.current) onResumed(item);
    } catch (err) {
      if (!live.current || err instanceof GateError) return;
      if (err instanceof ApiError) {
        // A 409 names the reason, such as an item that is no longer parked; the item is read again to show where it is.
        const reason = refusalText(err);
        setNotice(reason);
        if (err.status === 409) onRefused(reason);
      } else {
        // No answer arrived: Core may or may not have resumed the item, so the person sees the item as Core has it.
        const reason = 'The item may or may not have been resumed. It was read again.';
        setNotice(reason);
        onRefused(reason);
      }
    } finally {
      busy.current = false;
      if (live.current) setSending(false);
    }
  };

  return (
    <section aria-label="Parked" className="flex flex-col gap-2 rounded-control border border-caution p-3">
      <h3 className="score-label m-0 uppercase text-muted-foreground">Parked</h3>
      <p className="m-0 text-[13px] text-muted-foreground">
        <span data-field="cause">{CAUSES[parked.cause] ?? parked.cause}</span>, <time dateTime={parked.parkedAt}>{when(parked.parkedAt)}</time>
      </p>
      <p data-field="reason" className="m-0 whitespace-pre-wrap break-words">
        {parked.reason}
      </p>
      {(parked.pullRequest !== null || parked.verification !== null) && (
        <ul className="m-0 flex list-none flex-col gap-1 p-0 text-[13px]">
          {parked.pullRequest !== null && (
            <li className="break-all">
              Pull request:{' '}
              {isWebAddress(parked.pullRequest) ? (
                <a href={parked.pullRequest} target="_blank" rel="noopener noreferrer" className="text-primary">
                  {parked.pullRequest}
                </a>
              ) : (
                <span data-field="pull-request">{parked.pullRequest}</span>
              )}
            </li>
          )}
          {parked.verification !== null && (
            <li className="break-words">
              Verification:{' '}
              <a href={itemHref(parked.verification.id)} className="text-primary">
                {parked.verification.name}
              </a>
            </li>
          )}
        </ul>
      )}
      {storyGate ? (
        <div className="text-[13px]">
          <p className="m-0">The story continues in one of three ways:</p>
          <ul className="m-0 mt-1 flex flex-col gap-1 pl-5">
            <li>Add a subtask. Its completion starts a new check.</li>
            <li>
              Move the story by hand to <code>in-review</code>, then accept it in the acceptance view on its card. That
              overrides the check.
            </li>
            <li>Cancel the story.</li>
          </ul>
        </div>
      ) : (
        <div className="flex flex-wrap items-center gap-3">
          <button type="button" onClick={() => void resume()} disabled={sending} className={button}>
            Resume
          </button>
          <span className="text-[12px] text-muted-foreground">To give the agent your words, send a comment first.</span>
        </div>
      )}
      {notice !== null && (
        <p role="alert" className="m-0 text-[13px] text-destructive">
          {notice}
        </p>
      )}
    </section>
  );
}
