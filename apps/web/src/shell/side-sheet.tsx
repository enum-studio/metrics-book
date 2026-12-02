import { X } from "lucide-react";
import { type ReactNode, useEffect, useRef } from "react";

/**
 * The one sheet frame: a modal `<dialog>` on the right edge, so the browser
 * traps focus, makes the page behind inert and draws it in the top layer. It
 * is the whole screen on a phone and 32rem from 640px (`width` replaces the
 * wider limit), with a head with Close, a scrolling body and an optional
 * footer. Escape or a click on the backdrop closes it, focus moves into the
 * panel on open and each time `focusKey` changes, and goes back to `opener`
 * when the sheet leaves (or to what held focus before it opened, without one).
 */
export function SideSheet({
  label,
  heading,
  focusKey,
  opener,
  onClose,
  footer,
  width = "sm:max-w-lg",
  children,
}: {
  label: string;
  heading?: ReactNode;
  focusKey?: string;
  /** Where focus goes back to; null remembers whatever had focus when the sheet opened. */
  opener: HTMLElement | null;
  onClose: () => void;
  footer?: ReactNode;
  width?: string;
  children: ReactNode;
}) {
  const panel = useRef<HTMLDialogElement>(null);
  const close = useRef(onClose);
  const back = useRef(opener);
  const remembered = useRef<HTMLElement | null>(null);
  useEffect(() => {
    close.current = onClose;
    back.current = opener;
  });
  useEffect(() => {
    const dialog = panel.current;
    const before = document.activeElement;
    // Strict mode runs this twice; the second time focus is already in the
    // dialog, so the first element stays remembered.
    if (
      before instanceof HTMLElement &&
      before !== document.body &&
      !dialog?.contains(before)
    )
      remembered.current ??= before;
    if (dialog !== null && !dialog.open) dialog.showModal();
    document.documentElement.classList.add("overflow-hidden");
    return () => {
      document.documentElement.classList.remove("overflow-hidden");
      const target = back.current ?? remembered.current;
      if (target?.isConnected === true) {
        target.focus({ preventScroll: true });
        return;
      }
      // The opener has left the page: land on the page's main content.
      const main = document.querySelector<HTMLElement>("main");
      if (main === null) return;
      if (!main.hasAttribute("tabindex")) main.tabIndex = -1;
      main.focus({ preventScroll: true });
    };
  }, []);
  useEffect(() => {
    panel.current?.focus({ preventScroll: true });
  }, [focusKey]);
  return (
    <dialog
      ref={panel}
      aria-label={label}
      tabIndex={-1}
      data-side-sheet
      onCancel={(event) => {
        if (event.target !== event.currentTarget) return;
        event.preventDefault();
        close.current();
      }}
      onClose={(event) => {
        if (event.target !== event.currentTarget) return;
        close.current();
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget) close.current();
      }}
      className={`fixed inset-y-0 right-0 left-auto m-0 h-dvh max-h-dvh w-full max-w-none flex-col border-l border-border bg-surface p-0 text-ink shadow-card outline-none backdrop:bg-(--scrim) open:flex ${width}`}
    >
      <div className="flex items-center justify-between gap-3 border-b border-border px-4 py-3">
        <div className="min-w-0 text-meta text-ink-secondary">{heading}</div>
        <button
          type="button"
          className="icon-button"
          aria-label="Close"
          onClick={() => {
            close.current();
          }}
        >
          <X size={18} aria-hidden="true" />
        </button>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 py-4">
        {children}
      </div>
      {footer !== undefined && (
        <div className="flex flex-wrap gap-2 border-t border-border bg-surface px-4 py-3">
          {footer}
        </div>
      )}
    </dialog>
  );
}
