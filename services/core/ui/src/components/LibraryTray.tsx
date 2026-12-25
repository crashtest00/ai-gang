import { useEffect, useRef, type ReactNode } from 'react';
import { X } from 'lucide-react';

/** How the tray was closed; a close by button, Escape or backdrop gives focus back to whatever opened it. */
export type TrayClose = 'button' | 'escape' | 'backdrop';

/**
 * The library column (BF-092). A window of 768 pixels or more shows it as the fixed column beside the document,
 * whatever `open` says. A narrower one shows it as a tray over the document from the left edge, with a backdrop,
 * open only while `open` holds. Everything is done with `md:` classes, so the children render once at any width
 * and keep their state across a close and an open. A closed tray is `visibility: hidden`, so it is out of reach
 * of the keyboard and of a screen reader. The parent must be `position: relative`.
 */
export function LibraryTray({ id, open, onClose, children }: { id?: string; open: boolean; onClose: (how: TrayClose) => void; children: ReactNode }) {
  const closeButton = useRef<HTMLButtonElement>(null);
  // Opening by the Library button moves focus into the tray, so Escape reaches it; the open it starts with does not.
  const wasOpen = useRef(open);
  useEffect(() => {
    if (open && !wasOpen.current) closeButton.current?.focus();
    wasOpen.current = open;
  }, [open]);

  return (
    <>
      {open && <div data-testid="library-backdrop" aria-hidden="true" onClick={() => onClose('backdrop')} className="absolute inset-0 z-20 bg-black/40 md:hidden" />}
      <aside
        id={id}
        aria-label="Library"
        data-state={open ? 'open' : 'closed'}
        onKeyDown={(e) => {
          if (e.key !== 'Escape' || e.defaultPrevented || !open) return;
          e.preventDefault();
          onClose('escape');
        }}
        className={`absolute inset-y-0 left-0 z-30 flex w-[280px] max-w-full shrink-0 flex-col border-r border-border bg-background shadow-lg md:visible md:static md:z-auto md:shadow-none ${open ? '' : 'invisible max-md:-translate-x-full'}`}
      >
        <div className="flex shrink-0 justify-end px-2 pt-2 md:hidden">
          <button
            ref={closeButton}
            type="button"
            aria-label="Close library"
            onClick={() => onClose('button')}
            className="cursor-pointer rounded-control border-0 bg-transparent p-1.5 text-muted-foreground hover:text-foreground"
          >
            <X size={18} aria-hidden="true" />
          </button>
        </div>
        {children}
      </aside>
    </>
  );
}
