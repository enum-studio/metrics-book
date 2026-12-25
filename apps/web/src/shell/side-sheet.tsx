import { X } from "lucide-react";
import { type ReactNode, useEffect, useLayoutEffect, useRef } from "react";

/**
 * The whole screen on a phone; from 640 px it hangs from the top of the
 * window and is as tall as what it holds, so its head stays where it is when
 * that changes.
 */
const LARGE =
  "inset-x-0 top-0 mx-auto h-dvh max-h-dvh w-full sm:top-(--space-7) sm:h-fit sm:max-h-[calc(100dvh-2*var(--space-7))] sm:w-[calc(100%-2*var(--space-7))] sm:max-w-screen-2xl sm:rounded-card sm:border";

/**
 * A short form or question: it hangs from the top of the window, so its head
 * and what is above a growing part stay where they are.
 */
const DIALOG =
  "inset-x-0 top-(--space-5) mx-auto h-fit max-h-[calc(100dvh-2*var(--space-5))] w-[min(32rem,calc(100%-2*var(--space-4)))] rounded-card border sm:top-(--space-8) sm:max-h-[calc(100dvh-2*var(--space-8))]";

/** The same box, which on a phone is a sheet from below, near the thumb. */
const BELOW =
  "inset-x-0 top-auto bottom-0 mx-auto h-fit max-h-[calc(100dvh-2*var(--space-5))] w-full rounded-t-sheet border-t pb-(--safe-bottom,0px) sm:top-(--space-8) sm:bottom-auto sm:max-h-[calc(100dvh-2*var(--space-8))] sm:w-[min(32rem,calc(100%-2*var(--space-4)))] sm:rounded-card sm:border sm:pb-0";

/**
 * The one sheet frame: a modal `<dialog>` on the right edge, so the browser
 * traps focus, makes the page behind inert and draws it in the top layer. It
 * is the whole screen on a phone and 32rem from 640px (`width` replaces the
 * wider limit), with a head with Close, a scrolling body and an optional
 * footer. `large` draws it in the middle instead, near the window's size, and
 * `dialog` as a small box for a form or a question, which `below` draws from
 * the bottom edge on a phone. Escape or a click on the backdrop closes it, focus moves into the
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
  large = false,
  dialog = false,
  below = false,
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
  large?: boolean;
  dialog?: boolean;
  below?: boolean;
  children: ReactNode;
}) {
  const panel = useRef<HTMLDialogElement>(null);
  const close = useRef(onClose);
  const back = useRef(opener);
  const remembered = useRef<HTMLElement | null>(null);
  // A drag that starts in the panel and ends on the backdrop is a click on
  // the dialog to the browser, and not one that closes it.
  const startedInside = useRef(false);
  useEffect(() => {
    close.current = onClose;
    back.current = opener;
  });
  // Open before the effects of what it holds run, so a chart has a box to
  // measure when it draws.
  useLayoutEffect(() => {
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
  }, []);
  useEffect(() => {
    document.documentElement.classList.add("overflow-hidden");
    return () => {
      // A sheet opened from this one, or the one under it, still holds the page.
      if (document.querySelector("dialog[data-side-sheet][open]") === null)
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
    // A form starts at its first field; everything else at the sheet itself.
    const field = panel.current?.querySelector<HTMLElement>("[data-first]");
    (field ?? panel.current)?.focus({ preventScroll: true });
  }, [focusKey]);
  return (
    <dialog
      ref={panel}
      aria-label={label}
      tabIndex={-1}
      data-side-sheet
      data-mb-sealed=""
      onCancel={(event) => {
        if (event.target !== event.currentTarget) return;
        event.preventDefault();
        close.current();
      }}
      onClose={(event) => {
        if (event.target !== event.currentTarget) return;
        close.current();
      }}
      onPointerDown={(event) => {
        startedInside.current = event.target !== event.currentTarget;
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget && !startedInside.current)
          close.current();
      }}
      className={`fixed m-0 max-w-none flex-col border-border bg-surface p-0 text-ink shadow-card outline-none backdrop:bg-(--scrim) open:flex ${large ? LARGE : dialog ? (below ? BELOW : DIALOG) : `inset-y-0 right-0 left-auto h-dvh max-h-dvh w-full border-l ${width}`}`}
    >
      <div className="flex items-center justify-between gap-3 border-b border-border px-4 py-3">
        <div className="min-w-0 flex-1 text-meta text-ink-secondary">
          {heading}
        </div>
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
      <div
        // A question's text stands under its title and over its buttons.
        className={`min-h-0 flex-1 overflow-y-auto overscroll-contain py-4 ${dialog ? "px-4" : "px-5"}`}
      >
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
