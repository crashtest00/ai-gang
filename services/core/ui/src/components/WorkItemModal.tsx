import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ComponentType, type FormEvent, type KeyboardEvent } from 'react';
import { ApiError, GateError } from '../platform/api';
import { refusalText } from '../platform/library';
import { announceWorkItem, parkedOf, postComment, readWorkItem, type WorkItemComment, type WorkItemDetail } from '../platform/workItems';
import { AcceptancePanel } from './AcceptancePanel';
import { ParkedPanel } from './ParkedPanel';
import { ReleasePanel } from './ReleasePanel';
import { MarkdownView } from './MarkdownView';
import { sidewaysScroll } from './ui/sidewaysScroll';

/** Everything the modal can focus, for the Tab trap. */
export const FOCUSABLE = 'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';

export const button = 'h-8 rounded-control border border-border bg-transparent px-3 text-[13px] font-semibold outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50';

export const when = (iso: string) => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString();
};

/**
 * What the modal gives the decision card (Work Item Modal REQ-04, Decision Card REQ-04), which it renders for every item whose
 * `decision` is `open` or `closed`, above the comment form. The card reads `GET /api/decisions/<id>` itself; `onRefresh` makes
 * the modal read the item again, so that `commentable` is current, and `version` counts the comments added through the
 * modal's form, after each of which the card reads the decision again. `onAnswered` tells the shell that the decision has an answer.
 */
export interface DecisionCardProps {
  item: WorkItemDetail;
  /** The signed-in person. */
  username: string;
  version: number;
  onRefresh: () => Promise<void>;
  onAnswered: () => void;
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <span>
      {label}: {children}
    </span>
  );
}

function Details({ item }: { item: WorkItemDetail }) {
  const description = item.description ?? '';
  const assignee = item.assignee_user ?? item.assignee_agent_id ?? 'unassigned';
  return (
    <>
      <p className="m-0 flex flex-wrap gap-x-4 gap-y-1 text-[13px] text-muted-foreground">
        <Field label="Type">
          <span data-field="type">{item.type}</span>
        </Field>
        <Field label="Status">
          <span data-field="status">{item.status}</span>
        </Field>
        <Field label="Assignee">
          <span data-field="assignee">{assignee}</span>
        </Field>
        <Field label="Priority">
          <span data-field="priority">{item.priority === 0 ? 'none' : item.priority}</span>
        </Field>
      </p>
      {item.decision === null && (
        <section aria-label="Description" className={`flex shrink-0 flex-col ${sidewaysScroll} [&_.cm-content]:!px-0 [&_.cm-content]:!pb-2 [&_.cm-content]:!pt-0`}>
          {description.trim() === '' ? <p className="m-0 text-muted-foreground">No description.</p> : <MarkdownView text={description} />}
        </section>
      )}
    </>
  );
}

export function Comments({ comments, title = 'Comments' }: { comments: WorkItemComment[]; title?: string }) {
  return (
    <section aria-label={title} className="flex flex-col gap-2">
      <h3 className="score-label m-0 uppercase text-muted-foreground">{title}</h3>
      {comments.length === 0 && <p className="m-0 text-muted-foreground">No comments.</p>}
      <ul className="m-0 flex list-none flex-col gap-2 p-0">
        {comments.map((c) => (
          <li key={c.id} data-comment={c.id} className="rounded-control border border-border bg-surface-sunken p-2">
            <p className="m-0 text-[12px] text-muted-foreground">
              <span data-field="author">{c.author}</span>, <time dateTime={c.created_at}>{when(c.created_at)}</time>
            </p>
            <p className="m-0 mt-1 whitespace-pre-wrap break-words">{c.body}</p>
          </li>
        ))}
      </ul>
    </section>
  );
}

/** The comment form of REQ-05; it keeps the typed text on every failure. */
function CommentForm({ itemId, onAdded, onUnsure }: { itemId: string; onAdded: (c: WorkItemComment) => void; onUnsure: () => void }) {
  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const live = useRef(true);
  useEffect(() => () => void (live.current = false), []);

  const send = async (e: FormEvent) => {
    e.preventDefault();
    if (sending || text.trim() === '') return;
    setSending(true);
    setNotice(null);
    try {
      const comment = await postComment(itemId, text);
      if (!live.current) return;
      setText('');
      onAdded(comment);
    } catch (err) {
      if (!live.current || err instanceof GateError) return;
      if (err instanceof ApiError) {
        setNotice(refusalText(err));
      } else {
        // No answer arrived: Core may or may not hold the comment, so the person sees the item as Core has it.
        setNotice('The comment may not have been sent. The item was read again; check whether the comment is there before you send it again.');
        onUnsure();
      }
    } finally {
      if (live.current) setSending(false);
    }
  };

  return (
    <form aria-label="Add a comment" onSubmit={send} className="flex flex-col gap-2">
      <label className="flex flex-col gap-1 text-[13px]">
        Comment
        <textarea value={text} onChange={(e) => setText(e.target.value)} rows={3} className="rounded-control border border-border bg-surface-sunken p-2 text-[14px]" />
      </label>
      <div className="flex items-center gap-3">
        <button type="submit" disabled={sending || text.trim() === ''} className={button}>
          Send comment
        </button>
        {notice !== null && (
          <p role="alert" className="m-0 text-[13px] text-destructive">
            {notice}
          </p>
        )}
      </div>
    </form>
  );
}

/** `stale` is why a later read of a shown item failed; the item stays, so that text typed over it is not lost. */
type Read = { state: 'loading' } | { state: 'ok'; item: WorkItemDetail; stale?: string } | { state: 'missing' } | { state: 'failed'; message: string };

/** The link that opened the modal. The shell shows one modal at a time, and a link inside it opens the next one. */
let opener: HTMLElement | null = null;

/**
 * The work item modal (Work Item Modal REQ-01, REQ-04, REQ-05): one dialog over the current view, for the fragment's `item`.
 * The shell renders it with `key={itemId}`, so a change of item starts from nothing and a late answer for the earlier item
 * cannot reach it. It closes by its button and by Escape, never by a click outside.
 */
export function WorkItemModal({
  itemId,
  username,
  onClose,
  onAnswered,
  card: Card,
}: {
  itemId: string;
  username: string;
  onClose: () => void;
  onAnswered: () => void;
  card: ComponentType<DecisionCardProps>;
}) {
  const [read, setRead] = useState<Read>({ state: 'loading' });
  const [version, setVersion] = useState(0);
  // Why the last Resume was refused, kept here so that it still shows when the read that follows finds the marker gone (REQ-10).
  const [resumeRefusal, setResumeRefusal] = useState<string | null>(null);
  const dialog = useRef<HTMLDivElement>(null);
  const latest = useRef(0);
  const live = useRef(true);

  /** Reads the item. With `announce`, as after a write of the acceptance panel, the view behind is told the item as the list gives it. */
  const load = useCallback(async (announce = false) => {
    const mine = ++latest.current;
    try {
      const item = await readWorkItem(itemId);
      if (!live.current || mine !== latest.current) return;
      setRead({ state: 'ok', item });
      if (announce) {
        const { description, comments, decision, commentable, ...listed } = item;
        announceWorkItem(listed);
      }
    } catch (e) {
      if (!live.current || mine !== latest.current || e instanceof GateError) return;
      if (e instanceof ApiError && e.status === 404) return setRead({ state: 'missing' });
      const message = refusalText(e);
      setRead((r) => (r.state === 'ok' ? { ...r, stale: message } : { state: 'failed', message }));
    }
  }, [itemId]);

  useEffect(() => {
    live.current = true;
    void load();
    return () => {
      live.current = false;
    };
  }, [load]);

  // Focus moves in when the modal opens, and back to the link that opened it, if the page still has it, when it closes.
  // A browser refuses focus inside an inert view. App changes `inert` in a layout effect, so the opener is read in an earlier one and gets focus in a later, passive cleanup.
  // A link inside the modal replaces it with another item's: the view behind is then still inert, and the first opener is kept for the last close.
  useLayoutEffect(() => {
    const active = document.activeElement;
    if (active instanceof HTMLElement && active !== document.body && !dialog.current!.contains(active)) opener = active;
    dialog.current?.focus();
  }, []);
  useEffect(
    () => () => {
      if (opener?.isConnected && opener.closest('[inert]') !== null) return;
      if (opener?.isConnected) opener.focus();
      opener = null;
    },
    [],
  );

  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose]);

  // Tab stays inside the dialog, as the view behind is inert while it is open.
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

  const item = read.state === 'ok' ? read.item : null;
  const title = read.state === 'missing' ? 'No such work item' : (item?.display_name ?? 'Work item');

  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-foreground/30 p-2 sm:p-6">
      <div
        ref={dialog}
        role="dialog"
        aria-modal="true"
        aria-labelledby="work-item-title"
        tabIndex={-1}
        onKeyDown={trap}
        className={`flex max-h-full w-full ${item !== null && item.decision !== null ? 'max-w-[960px]' : 'max-w-[760px]'} flex-col gap-4 overflow-y-auto rounded-container border border-border bg-surface p-4 outline-none [box-shadow:var(--shadow-dialog)] sm:p-5`}
      >
        <div className="flex items-start justify-between gap-4">
          <h2 id="work-item-title" className="score-title m-0 break-words">
            {title}
          </h2>
          <button type="button" onClick={onClose} className={`${button} shrink-0`}>
            Close
          </button>
        </div>
        {read.state === 'loading' && <p className="m-0 text-muted-foreground">Loading…</p>}
        {(read.state === 'failed' || (read.state === 'ok' && read.stale !== undefined)) && (
          <div className="flex items-center gap-3">
            <p role="alert" className="m-0 text-destructive">
              {read.state === 'failed' ? read.message : read.stale}
            </p>
            <button type="button" onClick={() => void load()} className={button}>
              Read again
            </button>
          </div>
        )}
        {item !== null && (
          <>
            <Details item={item} />
            {parkedOf(item) !== null && (
              <ParkedPanel
                key={parkedOf(item)!.parkedAt}
                itemId={item.id}
                parked={parkedOf(item)!}
                onResumed={(resumed) => {
                  setResumeRefusal(null);
                  // The answer is the item as the list gives it, its marker cleared; the modal keeps its own fields, and the view behind is told.
                  setRead((r) => (r.state === 'ok' ? { ...r, item: { ...r.item, ...resumed, parked: null } } : r));
                  announceWorkItem({ ...resumed, parked: null });
                }}
                onRefused={(reason) => {
                  setResumeRefusal(reason);
                  void load();
                }}
              />
            )}
            {parkedOf(item) === null && resumeRefusal !== null && (
              <p role="alert" className="m-0 text-[13px] text-destructive">
                {resumeRefusal}
              </p>
            )}
            {item.type === 'story' && <AcceptancePanel key={item.id} itemId={item.id} status={item.status} onChanged={() => void load(true)} />}
            {item.type === 'release' && <ReleasePanel key={item.id} itemId={item.id} status={item.status} onChanged={() => void load(true)} />}
            {item.decision !== null && <Card item={item} username={username} version={version} onRefresh={() => load()} onAnswered={onAnswered} />}
            {item.decision === null && <Comments comments={item.comments} />}
            {item.commentable && (
              <CommentForm
                itemId={item.id}
                onAdded={(c) => {
                  setRead((r) => (r.state === 'ok' ? { ...r, item: { ...r.item, comments: [...r.item.comments, c] } } : r));
                  setVersion((v) => v + 1);
                }}
                onUnsure={() => void load()}
              />
            )}
          </>
        )}
      </div>
    </div>
  );
}
