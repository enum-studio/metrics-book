import { Ellipsis, Maximize2, X } from "lucide-react";
import {
  type ReactNode,
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import type { useLargeView } from "./large-view";
import { type BlockAction, StartButton } from "./records/start-actions";
import "./block-menu.css";

/**
 * What stands over a block on a phone, in one row: its first action, and a menu
 * with the others, the block's download and its large view. The menu is a sheet
 * whose content is always drawn, as the filter strip's is, so a file that is being
 * prepared goes on when the sheet closes.
 */
export function PhoneActions({
  actions: [first, ...others],
  large,
  children,
}: {
  actions: readonly BlockAction[];
  large?: ReturnType<typeof useLargeView>;
  /** The block's download, which opens its own ways over the sheet. */
  children?: ReactNode;
}) {
  const enlarge = large?.offered === true ? large : undefined;
  return (
    <>
      {first && <StartButton action={first} />}
      {(others.length > 0 || enlarge || children != null) && (
        <BlockMenu actions={others} large={enlarge}>
          {children}
        </BlockMenu>
      )}
    </>
  );
}

function BlockMenu({
  actions,
  large,
  children,
}: {
  actions: readonly BlockAction[];
  large: ReturnType<typeof useLargeView> | undefined;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const menu = useRef<HTMLDialogElement>(null);
  const more = useRef<HTMLButtonElement>(null);
  const setButton = large?.setButton;
  // The large view gives the focus back to what is still on the page.
  const hold = useCallback(
    (button: HTMLButtonElement | null) => {
      more.current = button;
      setButton?.(button);
    },
    [setButton],
  );
  useLayoutEffect(() => {
    const dialog = menu.current;
    const back = more.current;
    if (!open || dialog === null) return;
    dialog.showModal();
    dialog
      .querySelector<HTMLElement>(".pop-body button")
      ?.focus({ preventScroll: true });
    return () => {
      dialog.close();
      back?.focus({ preventScroll: true });
    };
  }, [open]);
  const close = () => {
    setOpen(false);
  };
  return (
    <>
      <button
        ref={hold}
        type="button"
        className="mb-button"
        data-block-more=""
        data-screen-only=""
        aria-label="More actions"
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => {
          setOpen(true);
        }}
      >
        <Ellipsis size={18} strokeWidth={1.75} aria-hidden="true" />
      </button>
      <dialog
        ref={menu}
        className={`block-menu ${open ? "pop" : ""}`}
        data-screen-only=""
        data-sheet={open ? "" : undefined}
        // As other sheets: out of reach of a project's stylesheet.
        data-mb-sealed={open ? "" : undefined}
        aria-label="Actions"
        // What the download opens reaches these handlers too.
        onClose={(event) => {
          if (event.target === event.currentTarget) close();
        }}
        onClick={(event) => {
          if (event.target === event.currentTarget) close();
        }}
      >
        <div className="pop-head">
          <span>Actions</span>
          <button
            type="button"
            className="icon-button pop-x"
            aria-label="Close"
            onClick={close}
          >
            <X size={18} aria-hidden="true" />
          </button>
        </div>
        <div className="pop-body">
          {actions.map(({ name, label, icon: Icon, start }) => (
            <button
              key={name}
              type="button"
              className="opt-row"
              data-start-action=""
              aria-haspopup="dialog"
              onClick={() => {
                // Its panel takes this one's place.
                close();
                start();
              }}
            >
              <Icon size={16} aria-hidden="true" />
              <span className="min-w-0 break-words">{label}</span>
            </button>
          ))}
          {children}
          {large && (
            <button
              type="button"
              className="opt-row"
              data-large-view=""
              aria-haspopup="dialog"
              onClick={() => {
                close();
                large.setOpen(true);
              }}
            >
              <Maximize2 size={16} aria-hidden="true" />
              <span>View large</span>
            </button>
          )}
        </div>
      </dialog>
    </>
  );
}
