import { memo, useCallback, useEffect, useState } from 'react';
import { ChevronRight, File, Folder, FolderOpen } from 'lucide-react';
import type { Listing, TreeEntry } from '../platform/library';

/** The folder the document view opens on, expanded and selected (UI Core Views REQ-09). */
const START_FOLDER = 'strategy';

/** Rows rendered per chunk; larger folders reveal the rest on request so they stay responsive. */
const ROW_CHUNK = 200;

/** A tree node's key: the repository and the folder's path inside it. */
const keyOf = (repo: string, path: string) => `${repo}/${path}`;

function SectionHeader({ label, open, onToggle }: { label: string; open: boolean; onToggle: () => void }) {
  return (
    <button
      type="button"
      aria-expanded={open}
      onClick={onToggle}
      className="score-label mb-1 flex w-full cursor-pointer items-center gap-1.5 border-0 bg-transparent p-0 text-left uppercase text-muted-foreground"
    >
      <ChevronRight size={9} aria-hidden className="shrink-0 transition-transform duration-[120ms]" style={{ transform: open ? 'rotate(90deg)' : 'none' }} />
      {label}
    </button>
  );
}

interface TreeState {
  expanded: Set<string>;
  selected: string | null;
  currentRef: string | null;
  toggle: (key: string) => void;
  onOpenFile: (ref: string) => void;
}

const Row = memo(function Row({ repo, entry, path, depth, state }: { repo: string; entry: TreeEntry; path: string; depth: number; state: TreeState }) {
  const pad = { paddingLeft: depth * 14 };
  if (entry.type === 'directory') {
    const key = keyOf(repo, path);
    const open = state.expanded.has(key);
    const selected = state.selected === key;
    return (
      <li>
        <button
          type="button"
          aria-expanded={open}
          aria-current={selected ? 'true' : undefined}
          onClick={() => state.toggle(key)}
          title={`${path}/`}
          style={pad}
          className={`flex w-full cursor-pointer items-center gap-1.5 border-0 py-1 text-left text-[13px] text-foreground hover:bg-surface ${selected ? 'bg-surface font-semibold' : 'bg-transparent'}`}
        >
          {open ? <FolderOpen size={12} aria-hidden className="shrink-0" /> : <Folder size={12} aria-hidden className="shrink-0 fill-current" />}
          <span className="truncate">{entry.name}/</span>
        </button>
        {open && <Entries repo={repo} entries={entry.children} parent={path} depth={depth + 1} state={state} />}
      </li>
    );
  }
  const current = entry.ref === state.currentRef;
  return (
    <li>
      <button
        type="button"
        aria-current={current ? 'page' : undefined}
        onClick={() => state.onOpenFile(entry.ref)}
        title={path}
        style={pad}
        className={`flex w-full cursor-pointer items-center gap-1.5 border-0 py-1 text-left text-[13px] text-foreground hover:bg-surface ${current ? 'bg-surface font-semibold' : 'bg-transparent'}`}
      >
        <File size={12} aria-hidden className="shrink-0" />
        <span className="min-w-0 flex-1 truncate">{entry.name}</span>
        {entry.id !== null && (
          <span data-status className="score-label shrink-0 pr-1 text-[10px] uppercase text-muted-foreground">
            {entry.status ?? 'No status'}
          </span>
        )}
      </button>
    </li>
  );
});

function Entries({ repo, entries, parent, depth, state }: { repo: string; entries: TreeEntry[]; parent: string; depth: number; state: TreeState }) {
  const [shown, setShown] = useState(ROW_CHUNK);
  const pad = { paddingLeft: depth * 14 };
  if (entries.length === 0) return <p style={pad} className="m-0 py-1 text-[12.5px] text-muted-foreground">Empty.</p>;
  const remaining = entries.length - shown;
  return (
    <ul className="m-0 list-none p-0">
      {entries.slice(0, shown).map((entry) => {
        const path = parent === '' ? entry.name : `${parent}/${entry.name}`;
        return <Row key={path} repo={repo} entry={entry} path={path} depth={depth} state={state} />;
      })}
      {remaining > 0 && (
        <li>
          <button
            type="button"
            onClick={() => setShown((n) => n + ROW_CHUNK)}
            style={pad}
            className="w-full cursor-pointer border-0 bg-transparent py-1 text-left text-[12.5px] text-muted-foreground hover:bg-surface"
          >
            Show more ({remaining} more)
          </button>
        </li>
      )}
    </ul>
  );
}

/** The folders to open with: each repository's `strategy/`, the first of them selected. */
function startState(listing: Listing): { expanded: Set<string>; selected: string | null } {
  const expanded = new Set<string>();
  let selected: string | null = null;
  for (const { repo, tree } of listing.git) {
    if (tree.some((e) => e.type === 'directory' && e.name === START_FOLDER)) {
      const key = keyOf(repo, START_FOLDER);
      expanded.add(key);
      selected ??= key;
    }
  }
  return { expanded, selected };
}

/**
 * Gonq's folder sidebar, reading Core's library listing: the git portion's folders per repository, opening on
 * `strategy/` expanded and selected, and "Other documents", the non-git artifacts by original filename. Each
 * registered document shows its recorded status (REQ-10).
 */
export function FolderSidebar({ listing, currentRef, onOpenFile }: { listing: Listing; currentRef: string | null; onOpenFile: (ref: string) => void }) {
  const [start] = useState(() => startState(listing));
  const [expanded, setExpanded] = useState<Set<string>>(start.expanded);
  const [selected, setSelected] = useState<string | null>(start.selected);
  const [closedRepos, setClosedRepos] = useState<Set<string>>(new Set());
  const [othersOpen, setOthersOpen] = useState(false);

  const toggle = useCallback((key: string) => {
    setSelected(key);
    setExpanded((prev) => {
      const next = new Set(prev);
      if (!next.delete(key)) next.add(key);
      return next;
    });
  }, []);
  // The open document's folders are expanded, so the tree always shows where it is.
  useEffect(() => {
    const m = currentRef === null ? null : /^git\/([^/]+)\/(.+)$/.exec(currentRef);
    if (m === null) return;
    const parts = m[2].split('/').slice(0, -1);
    const keys = parts.map((_, i) => keyOf(m[1], parts.slice(0, i + 1).join('/')));
    setExpanded((prev) => (keys.every((k) => prev.has(k)) ? prev : new Set([...prev, ...keys])));
  }, [currentRef]);
  const state: TreeState = { expanded, selected, currentRef, toggle, onOpenFile };

  return (
    <nav aria-label="Documents" className="min-h-0 flex-1 overflow-y-auto px-4 py-3">
      {listing.git.map(({ repo, tree }) => (
        <section key={repo} className="mb-4">
          <SectionHeader
            label={repo}
            open={!closedRepos.has(repo)}
            onToggle={() =>
              setClosedRepos((prev) => {
                const next = new Set(prev);
                if (!next.delete(repo)) next.add(repo);
                return next;
              })
            }
          />
          {!closedRepos.has(repo) && <Entries repo={repo} entries={tree} parent="" depth={0} state={state} />}
        </section>
      ))}
      <section>
        <SectionHeader label="Other documents" open={othersOpen} onToggle={() => setOthersOpen((o) => !o)} />
        {othersOpen &&
          (listing.artifacts.length === 0 ? (
            <p className="m-0 text-[13px] text-muted-foreground">No other documents.</p>
          ) : (
            <ul className="m-0 list-none p-0">
              {listing.artifacts.map((a) => (
                <li key={a.id}>
                  <button
                    type="button"
                    aria-current={a.id === currentRef ? 'page' : undefined}
                    onClick={() => onOpenFile(a.id)}
                    title={a.originalFilename}
                    className={`flex w-full cursor-pointer items-center gap-1.5 border-0 py-1 text-left text-[13px] text-foreground hover:bg-surface ${a.id === currentRef ? 'bg-surface font-semibold' : 'bg-transparent'}`}
                  >
                    <File size={12} aria-hidden className="shrink-0" />
                    <span className="truncate">{a.originalFilename}</span>
                  </button>
                </li>
              ))}
            </ul>
          ))}
      </section>
    </nav>
  );
}
