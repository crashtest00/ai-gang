import { useId, useState, type ReactNode } from 'react';

/** Tailwind's `md` breakpoint: a window under 768 pixels wide is narrow. */
const WIDE = '(min-width: 768px)';

/** Whether the window is wide now. jsdom may have no `matchMedia`; its absence counts as a wide window. */
function isWide(): boolean {
  return typeof window.matchMedia !== 'function' || window.matchMedia(WIDE).matches;
}

/**
 * A view's title with a "Filters" button beside it, and the view's filter form, which the button shows and hides
 * (BF-094). The filters start hidden in a narrow window and shown in a wide one; that is worked out once, when the view
 * opens, and is not stored between visits. A hidden form stays mounted with the `hidden` attribute (and the `hidden`
 * class, since a display utility would outrank the attribute), so it keeps its
 * controls and makes no read, and is out of reach of the keyboard and of a screen reader.
 *
 * `count` is the number of filters set. `note` is shown beside the title while the filters are hidden. `notices` sit
 * between the title and the form. The button and the form appear only when `ready`.
 */
export function FilterPanel({
  title,
  count,
  note,
  notices,
  ready = true,
  children,
}: {
  title: string;
  count: number;
  note?: ReactNode;
  notices?: ReactNode;
  ready?: boolean;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(isWide);
  const id = useId();
  return (
    <>
      <div className="mb-4 flex flex-wrap items-center gap-x-3 gap-y-2">
        <h1 className="score-title m-0">{title}</h1>
        {ready && (
          <button
            type="button"
            aria-expanded={open}
            aria-controls={id}
            onClick={() => setOpen((o) => !o)}
            className="score-ui rounded-control border border-border bg-surface px-2 py-1 text-foreground hover:border-primary"
          >
            {count > 0 ? `Filters (${count})` : 'Filters'}
          </button>
        )}
        {ready && !open && note !== undefined && <span className="score-ui text-muted-foreground" data-field="filters-note">{note}</span>}
      </div>
      {notices}
      {ready && (
        <form id={id} aria-label="Filters" hidden={!open} className={`score-ui mb-4 flex-wrap items-end gap-4 ${open ? 'flex' : 'hidden'}`} onSubmit={(e) => e.preventDefault()}>
          {children}
        </form>
      )}
    </>
  );
}
