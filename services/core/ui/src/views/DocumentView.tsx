import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { EditToolbar } from '../components/EditToolbar';
import { EditorContextMenu } from '../components/EditorContextMenu';
import { TableToolbar } from '../components/TableToolbar';
import type { TableTarget } from '../editor/tables';
import { CommentsSidebar } from '../components/CommentsSidebar';
import { UnsavedChangesDialog, type UnsavedChoice } from '../components/UnsavedChangesDialog';
import { ConflictDialog, type ConflictChoice } from '../components/ConflictDialog';
import { ChatPanel } from '../chat/ChatPanel';
import { FolderSidebar } from '../components/FolderSidebar';
import { StatusPanel } from '../components/StatusPanel';
import { LibraryTray, type TrayClose } from '../components/LibraryTray';
import { MergePanel, type RepoMergeState } from '../components/MergePanel';
import { listThreads, threadKey } from '../components/threads';
import { isCommentableAt, selectionRange, type ThreadTarget } from '../components/newThread';
import { parseCommentMarkers, appendToThread, deleteThread, editThreadMessage, normalizeAnchor, setThreadStatus } from '../comment-threads';
import { RawSwitch } from '../components/RawSwitch';
import { MarkdownEditor, type EditorHandle, type EditorSelection } from '../editor/MarkdownEditor';
import { setLinkHandler } from '../editor/openLink';
import { useDocument } from '../document/useDocument';
import { guardClose } from '../platform/lifecycle';
import { GateError } from '../platform/api';
import { resolveLibraryRef } from '../platform/images';
import { AGENT_SKILL, AGENT_SKILL_FILENAME } from '../agent-skill/skill';
import {
  SaveConflictError,
  mergeToMain,
  readDocument,
  readListing,
  readStatus,
  refusalText,
  saveDocument,
  setStatus as setDocumentStatus,
  type DocumentStatus,
  type Listing,
  type TreeEntry,
} from '../platform/library';
import type { Route } from '../route';

/** The open document's place in the library: its ref, its record's id (null when it has none) and its repository. */
interface Opened {
  ref: string;
  id: string | null;
  repo: string | null;
  name: string;
}

/** A document that is not UTF-8 text is shown as its size and a download, not in the editor. */
interface Binary {
  ref: string;
  name: string;
  bytes: Uint8Array;
}

function findFile(tree: TreeEntry[], ref: string): Extract<TreeEntry, { type: 'file' }> | null {
  for (const e of tree) {
    if (e.type === 'file' && e.ref === ref) return e;
    if (e.type === 'directory') {
      const hit = findFile(e.children, ref);
      if (hit !== null) return hit;
    }
  }
  return null;
}

/** Where `ref` lives in the listing; null when the listing does not hold it. */
function locate(listing: Listing, ref: string): Opened | null {
  for (const { repo, tree } of listing.git) {
    const file = findFile(tree, ref);
    if (file !== null) return { ref, id: file.id, repo, name: file.name };
  }
  const other = listing.artifacts.find((a) => a.id === ref);
  return other === undefined ? null : { ref, id: other.id, repo: null, name: other.originalFilename };
}

function decodeText(bytes: Uint8Array): string | null {
  try {
    // ignoreBOM keeps a leading BOM in the text so it is not silently dropped.
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return null;
  }
}

/** Offers a file the browser saves; a blob URL makes no request. */
function download(name: string, data: BlobPart, type: string) {
  const url = URL.createObjectURL(new Blob([data], { type }));
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.click();
  URL.revokeObjectURL(url);
}

/**
 * The document view (UI Core Views REQ-09 to REQ-13, REQ-15): Gonq's editor, comment threads, folder sidebar
 * and conflict dialog on Core's library API, with the status control, the content hint and Merge to main.
 */
export function DocumentView({
  username,
  openRef,
  go,
  active,
  trayCloses = 0,
}: {
  username: string;
  openRef: string | undefined;
  go: (next: Route) => void;
  /** False while the search panel or the work item modal is over the view: its keyboard shortcuts then do nothing. */
  active: boolean;
  /**
   * Counts the document results followed from the search panel (Universal Search REQ-04). Each new count closes the library
   * tray, also when the result is the document already open, whose `openRef` does not change.
   */
  trayCloses?: number;
}) {
  const session = useDocument();
  const { meta, text } = session;
  const rawAll = session.raw;
  const activeId = session.activeId;
  const [listing, setListing] = useState<Listing | null>(null);
  const [opened, setOpened] = useState<Opened | null>(null);
  const [binary, setBinary] = useState<Binary | null>(null);
  const [status, setStatus] = useState<DocumentStatus | null>(null);
  const [statusRefusal, setStatusRefusal] = useState<string | null>(null);
  const [statusBusy, setStatusBusy] = useState(false);
  const [merges, setMerges] = useState<Record<string, RepoMergeState | undefined>>({});
  const [error, setError] = useState<string | null>(null);
  const [commentsOpen, setCommentsOpen] = useState(false);
  // The library tray of a narrow window (BF-092): open at the start only when no document is named, since choosing one is then all there is to do.
  const [libraryOpen, setLibraryOpen] = useState(openRef === undefined);
  const libraryButton = useRef<HTMLButtonElement>(null);
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [draft, setDraft] = useState<{ target: ThreadTarget; text: string; anchor?: string } | null>(null);
  const [tableTarget, setTableTarget] = useState<TableTarget | null>(null);
  const [selection, setSelection] = useState<EditorSelection | null>(null);
  const [caret, setCaret] = useState<number | null>(null);
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const [asking, setAsking] = useState<{ name: string; resolve: (c: UnsavedChoice) => void } | null>(null);
  const [conflict, setConflict] = useState<{ name: string; resolve: (c: ConflictChoice) => void } | null>(null);
  const editor = useRef<EditorHandle>(null);
  const threads = useMemo(() => (meta === null ? [] : listThreads(text)), [meta, text]);
  // A thread a person writes carries the session's username as its author (REQ-15).
  const authorName = username;

  const failed = (e: unknown) => {
    if (!(e instanceof GateError)) setError(refusalText(e));
  };

  const refreshListing = useCallback(async () => {
    try {
      const next = await readListing();
      setListing(next);
      return next;
    } catch (e) {
      failed(e);
      return null;
    }
  }, []);

  /** Reads the status afresh; a failed read leaves no earlier hint on screen (REQ-11). */
  const refreshStatus = useCallback(async (id: string | null) => {
    setStatus(null);
    if (id === null) return;
    try {
      setStatus(await readStatus(id));
    } catch (e) {
      failed(e);
    }
  }, []);

  useEffect(() => {
    void refreshListing();
  }, [refreshListing]);

  /** Reads `ref` and shows it in place of whatever was open. */
  const load = useCallback(
    async (ref: string) => {
      const current = (await refreshListing()) ?? listing;
      const where = current === null ? null : locate(current, ref);
      if (where === null) {
        setError(`${ref} is not in the library.`);
        return;
      }
      try {
        const { bytes, etag } = await readDocument(ref);
        const decoded = decodeText(bytes);
        if (activeId !== null) session.close(activeId);
        setError(null);
        setStatusRefusal(null);
        setOpened(where);
        if (decoded === null) setBinary({ ref, name: where.name, bytes });
        else {
          setBinary(null);
          session.open({ name: where.name, path: ref, etag, text: decoded });
        }
        await refreshStatus(where.id);
      } catch (e) {
        failed(e);
      }
    },
    [listing, activeId, session.close, session.open, refreshListing, refreshStatus],
  );

  /** Writes the open document; true when Core has it. A 409 offers Overwrite or Cancel (REQ-13). */
  const save = useCallback(async (): Promise<boolean> => {
    if (activeId === null || opened === null) return true;
    const tab = session.peek(activeId);
    if (tab === null) return true;
    // What is written is what is marked saved, even if typing continues meanwhile.
    const snapshot = tab.text;
    let etag = tab.meta.etag ?? '';
    for (;;) {
      try {
        etag = await saveDocument(opened.ref, snapshot, etag);
        break;
      } catch (e) {
        if (!(e instanceof SaveConflictError) || e.etag === null) {
          failed(e);
          return false;
        }
        const choice = await new Promise<ConflictChoice>((resolve) => setConflict({ name: opened.name, resolve }));
        setConflict(null);
        // Cancel leaves the editor's text unsaved; Overwrite saves again with the present hash.
        if (choice === 'cancel') return false;
        etag = e.etag;
      }
    }
    setError(null);
    session.saved(activeId, { ...tab.meta, etag }, snapshot);
    await refreshListing();
    await refreshStatus(opened.id);
    return true;
  }, [activeId, opened, session.peek, session.saved, refreshListing, refreshStatus]);

  /** Resolves true when the open document may be replaced: clean, saved or discarded. */
  const confirmLeave = useCallback(async (): Promise<boolean> => {
    if (activeId === null) return true;
    const tab = session.peek(activeId);
    if (tab === null || !tab.dirty) return true;
    const choice = await new Promise<UnsavedChoice>((resolve) => setAsking({ name: tab.meta.name, resolve }));
    setAsking(null);
    if (choice === 'save') return save();
    return choice === 'discard';
  }, [activeId, session.peek, save]);

  // The fragment names the document to show; a change of it with unsaved edits asks first.
  const shownRef = opened?.ref ?? null;
  useEffect(() => {
    if (openRef === undefined || openRef === shownRef) return;
    let live = true;
    void (async () => {
      if (!(await confirmLeave())) {
        if (live) go({ view: 'documents', ref: shownRef ?? undefined });
        return;
      }
      if (live) await load(openRef);
    })();
    return () => {
      live = false;
    };
    // Only a new ref in the fragment starts this.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openRef]);

  const openFile = useCallback((ref: string) => go({ view: 'documents', ref }), [go]);
  const chooseFile = useCallback(
    (ref: string) => {
      setLibraryOpen(false);
      openFile(ref);
    },
    [openFile],
  );
  const seenTrayCloses = useRef(trayCloses);
  useEffect(() => {
    if (trayCloses === seenTrayCloses.current) return;
    seenTrayCloses.current = trayCloses;
    setLibraryOpen(false);
  }, [trayCloses]);
  const closeLibrary = useCallback((_how: TrayClose) => {
    setLibraryOpen(false);
    libraryButton.current?.focus();
  }, []);

  // Ctrl/Cmd+click on a link: a library file beside the document opens here; nothing else is opened (REQ-01).
  useEffect(
    () =>
      setLinkHandler((href) => {
        const ref = opened === null ? null : resolveLibraryRef(href, opened.ref);
        if (ref !== null && listing !== null && locate(listing, ref) !== null) openFile(ref);
        else setError(`${href} is not a document in the library, so it is not opened here.`);
      }),
    [opened, listing, openFile],
  );

  const setDocStatus = useCallback(
    async (next: string) => {
      if (opened?.id == null) return;
      setStatusBusy(true);
      setStatusRefusal(null);
      try {
        await setDocumentStatus(opened.id, next);
      } catch (e) {
        if (!(e instanceof GateError)) setStatusRefusal(refusalText(e));
      } finally {
        setStatusBusy(false);
      }
      await refreshListing();
      await refreshStatus(opened.id);
    },
    [opened, refreshListing, refreshStatus],
  );

  const merge = useCallback(
    async (repo: string) => {
      setMerges((m) => ({ ...m, [repo]: { busy: true, outcome: null } }));
      let outcome;
      try {
        outcome = await mergeToMain(repo);
      } catch (e) {
        if (e instanceof GateError) return;
        // A 400 or 404 refusal names no paths; a 409 comes back as an outcome, with them.
        outcome = { ok: false as const, error: refusalText(e), paths: [] };
      }
      setMerges((m) => ({ ...m, [repo]: { busy: false, outcome } }));
      await refreshListing();
      if (opened !== null) await refreshStatus(opened.id);
    },
    [opened, refreshListing, refreshStatus],
  );

  // Switching documents: the comments sidebar goes back to All threads.
  useEffect(() => {
    setSelectedKey(null);
    setDraft(null);
    setSelection(null);
    setCaret(null);
  }, [activeId]);

  const textRef = useRef(text);
  textRef.current = text;
  const liveSelection = useMemo(() => {
    const range = selection === null ? null : selectionRange(text, selection.from, selection.to);
    return selection !== null && range !== null ? { ...range, x: selection.x, y: selection.y } : null;
  }, [selection, text]);
  const liveCaret = caret !== null && caret <= text.length ? caret : null;
  const canAddAtCursor = liveCaret !== null && isCommentableAt(text, liveCaret);

  /** Brings the marker of a thread into view; a thread with no marker has nothing to scroll to. */
  const revealThread = useCallback((doc: string, id: string, ordinal: number) => {
    const marker = parseCommentMarkers(doc).get(id)?.[ordinal];
    if (marker) editor.current?.reveal(marker.from);
  }, []);

  const startDraft = useCallback(
    (target: ThreadTarget) => {
      const anchor = typeof target === 'number' ? undefined : normalizeAnchor(text.slice(target.from, target.to));
      setSelectedKey(null);
      setCommentsOpen(true);
      setDraft({ target, text, ...(anchor === undefined ? {} : { anchor }) });
    },
    [text],
  );
  const addComment = useCallback(() => {
    if (liveSelection !== null) startDraft(liveSelection);
    else if (canAddAtCursor && liveCaret !== null) startDraft(liveCaret);
  }, [liveSelection, canAddAtCursor, liveCaret, startDraft]);

  const submitDraft = useCallback(
    (body: string) => {
      if (draft === null || body.trim() === '') return;
      if (draft.text !== text) {
        setDraft(null);
        return setError('The document changed while you were writing; start the comment again.');
      }
      try {
        if (editor.current === null) throw new Error('No document is open.');
        const before = new Set(listThreads(text).map((t) => t.thread.id));
        const next = editor.current.createThread(draft.target, authorName, body.trim());
        const created = listThreads(next).find((t) => !before.has(t.thread.id));
        setError(null);
        setDraft(null);
        setSelection(null);
        editor.current?.collapse();
        if (created) {
          setSelectedKey(created.key);
          revealThread(next, created.thread.id, created.ordinal);
        }
      } catch (e) {
        failed(e);
      }
    },
    [draft, text, authorName, revealThread],
  );

  /** Applies a comment-thread edit to the thread `key` names. */
  const threadOp = useCallback(
    (key: string, op: (doc: string, at: { id: string; ordinal: number }) => string) => {
      const item = threads.find((t) => t.key === key);
      if (item === undefined) return false;
      try {
        editor.current?.setText(op(text, { id: item.thread.id, ordinal: item.ordinal }));
        setError(null);
        return true;
      } catch (e) {
        failed(e);
        return false;
      }
    },
    [threads, text],
  );
  const reply = (key: string, body: string) => body.trim() !== '' && threadOp(key, (doc, at) => appendToThread(doc, at, authorName, body.trim()));
  const setThread = (key: string, s: 'open' | 'resolved') => threadOp(key, (doc, at) => setThreadStatus(doc, at, s));
  const edit = (key: string, body: string) => body.trim() !== '' && threadOp(key, (doc, at) => editThreadMessage(doc, at, body.trim()));
  const remove = (key: string) => threadOp(key, (doc, at) => deleteThread(doc, at)) && setSelectedKey(null);

  const openThread = useCallback(
    (key: string) => {
      setSelectedKey(key);
      setCommentsOpen(true);
      const item = listThreads(textRef.current).find((t) => t.key === key);
      if (item) revealThread(textRef.current, item.thread.id, item.ordinal);
    },
    [revealThread],
  );

  const undo = useCallback(() => editor.current?.undo(), []);
  const redo = useCallback(() => editor.current?.redo(), []);
  const clipboardOp = (op: 'cut' | 'copy' | 'paste') => () => {
    editor.current?.[op]().then(
      () => setError(null),
      (e: unknown) => setError(e instanceof Error ? e.message : String(e)),
    );
  };

  // While this view shows with no search panel and no work item modal over it: Ctrl/Cmd+S saves, and Ctrl/Cmd+Z and Y outside a text field undo and redo the editor.
  const saveRef = useRef(save);
  saveRef.current = save;
  useEffect(() => {
    if (!active) return;
    const onKey = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
      const key = e.key.toLowerCase();
      // Undo in the editor is CodeMirror's own, as it is in any other text field.
      const field = (e.target as HTMLElement | null)?.closest?.('input, textarea, select, .cm-editor') ?? null;
      let run: (() => unknown) | null = null;
      if (key === 's' && !e.shiftKey) run = () => saveRef.current();
      else if (field === null && key === 'z') run = e.shiftKey ? redo : undo;
      else if (field === null && key === 'y') run = redo;
      if (run === null) return;
      e.preventDefault();
      void run();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [active, undo, redo]);

  // Leaving the page with unsaved changes asks first.
  const dirtyRef = useRef(session.dirtyIds);
  dirtyRef.current = session.dirtyIds;
  useEffect(() => guardClose(() => dirtyRef.current().length > 0), []);

  return (
    <div className="relative flex h-full min-h-0 w-full">
      <LibraryTray id="library-tray" open={libraryOpen} onClose={closeLibrary}>
        {listing === null ? (
          <p className="m-0 px-4 py-3 text-muted-foreground">Loading…</p>
        ) : (
          <>
            <MergePanel repos={listing.git} states={merges} onMerge={(repo) => void merge(repo)} />
            <FolderSidebar listing={listing} currentRef={opened?.ref ?? null} onOpenFile={chooseFile} />
          </>
        )}
        <ChatPanel repos={listing === null ? [] : listing.git.map((g) => g.repo)} />
      </LibraryTray>
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        {/* With no document open the row holds only the Library button, so a wide window, which has no such button, shows no row. */}
        <div className={`flex shrink-0 flex-wrap items-center gap-x-3 gap-y-2 border-b border-border px-4 py-2 md:flex-nowrap md:px-6 ${opened === null ? 'md:hidden' : ''}`}>
          <button
            ref={libraryButton}
            type="button"
            aria-expanded={libraryOpen}
            aria-controls="library-tray"
            onClick={() => setLibraryOpen(true)}
            className="score-ui cursor-pointer rounded-control border border-border bg-transparent px-3 py-1 text-foreground md:hidden"
          >
            Library
          </button>
          {opened !== null && (
            <>
              <h1 className="score-subheading m-0 min-w-[10rem] flex-1 truncate md:min-w-0" title={opened.ref}>
              {opened.name}
              {session.dirty && <span aria-label="unsaved changes" title="Unsaved changes" className="ml-1.5 text-primary">●</span>}
            </h1>
            {meta !== null && (
              <button type="button" aria-label="Save document" title="Save (Ctrl+S)" onClick={() => void save()} className="score-ui cursor-pointer rounded-control border border-border bg-transparent px-3 py-1 text-foreground disabled:opacity-50">
                Save
              </button>
            )}
            {meta !== null && (
              <button type="button" aria-pressed={commentsOpen} onClick={() => { setSelectedKey(null); setDraft(null); setCommentsOpen((o) => !o); }} className="score-ui cursor-pointer rounded-control border border-border bg-transparent px-3 py-1 text-foreground">
                Comments
              </button>
            )}
            <button
              type="button"
              title="Download the comment-thread skill for AI agents"
              onClick={() => download(AGENT_SKILL_FILENAME, AGENT_SKILL, 'text/markdown;charset=utf-8')}
              className="score-ui cursor-pointer border-0 bg-transparent p-0 text-primary underline"
            >
              Agent skill
            </button>
            </>
          )}
        </div>
        {opened !== null && opened.id !== null && <StatusPanel status={status} refusal={statusRefusal} busy={statusBusy} onSet={(s) => void setDocStatus(s)} />}
        {meta !== null && <EditToolbar canUndo={session.canUndo} canRedo={session.canRedo} onUndo={undo} onRedo={redo} onFormat={(f, url) => editor.current?.format(f, url)} />}
        {meta !== null && tableTarget !== null && (
          <TableToolbar target={tableTarget} onAction={(op) => editor.current?.tableAction(op)} onReturn={() => editor.current?.focusTableCell()} onLeave={() => editor.current?.releaseTable()} />
        )}
        {(error !== null || opened === null || binary !== null) && (
          <div className="mx-auto box-border w-full max-w-[760px] shrink-0 px-4 pt-5 md:px-10">
            {error !== null && (
              <div role="alert" className="mb-5 rounded-control border border-destructive px-3 py-2 text-[13px] text-destructive">
                {error}
              </div>
            )}
            {opened === null && error === null && <p className="text-muted-foreground">Choose a document in the tree to open it.</p>}
            {binary !== null && (
              <p className="text-muted-foreground">
                {binary.name} is not UTF-8 text ({binary.bytes.length} bytes), so it is not shown in the editor.{' '}
                <button type="button" onClick={() => download(binary.name, binary.bytes as BlobPart, 'application/octet-stream')} className="cursor-pointer border-0 bg-transparent p-0 text-primary underline">
                  Download it
                </button>
              </p>
            )}
          </div>
        )}
        {meta !== null && activeId !== null && (
          <MarkdownEditor
            ref={editor}
            tabId={activeId}
            text={text}
            raw={rawAll}
            tabIds={session.tabIds}
            docPath={meta.path}
            onOpenThread={(id, ordinal) => {
              const key = threadKey(id, ordinal);
              if (!listThreads(textRef.current).some((t) => t.key === key)) return;
              setDraft(null);
              openThread(key);
            }}
            onTable={setTableTarget}
            onContextMenu={(x, y) => setMenu({ x, y })}
            onChange={session.edited}
            onSelection={(sel, head) => {
              setSelection(sel);
              setCaret(head);
            }}
          />
        )}
        {meta !== null && <RawSwitch raw={rawAll} onChange={session.setRaw} />}
      </div>
      {commentsOpen && meta !== null && (
        <CommentsSidebar
          threads={threads}
          selectedKey={selectedKey}
          onOpen={(key) => {
            setDraft(null);
            openThread(key);
          }}
          onClose={() => setSelectedKey(null)}
          onDismiss={() => setCommentsOpen(false)}
          draft={draft === null ? null : { anchor: draft.anchor }}
          canAdd={liveSelection !== null || canAddAtCursor}
          onAdd={addComment}
          onCancelDraft={() => setDraft(null)}
          onSubmitDraft={submitDraft}
          onReply={reply}
          onSetStatus={setThread}
          onEdit={edit}
          onDelete={remove}
        />
      )}
      {menu !== null && (
        <EditorContextMenu
          x={menu.x}
          y={menu.y}
          onClose={() => setMenu(null)}
          items={[
            { label: 'Add Comment', onSelect: addComment, disabled: liveSelection === null && !canAddAtCursor },
            { label: 'Cut', onSelect: clipboardOp('cut'), disabled: selection === null, divider: true },
            { label: 'Copy', onSelect: clipboardOp('copy'), disabled: selection === null },
            { label: 'Paste', onSelect: clipboardOp('paste') },
            { label: 'Select All', onSelect: () => editor.current?.selectAll(), divider: true },
            { label: 'Bold', onSelect: () => editor.current?.format('bold'), divider: true },
            { label: 'Italic', onSelect: () => editor.current?.format('italic') },
          ]}
        />
      )}
      {liveSelection !== null && draft === null && (
        <button
          type="button"
          aria-label="Comment on selection"
          title="Add comment"
          // Keep the text selected while the button is pressed.
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => startDraft(liveSelection)}
          style={{ position: 'fixed', left: liveSelection.x, top: liveSelection.y }}
          className="z-10 cursor-pointer rounded-control border border-solid border-border bg-background px-1 py-0.5 text-sm leading-none shadow-sm"
        >
          💬
        </button>
      )}
      {conflict !== null && <ConflictDialog name={conflict.name} deleted={false} onChoose={conflict.resolve} />}
      {asking !== null && <UnsavedChangesDialog name={asking.name} onChoose={asking.resolve} />}
    </div>
  );
}
