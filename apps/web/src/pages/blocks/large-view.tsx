import { Maximize2 } from "lucide-react";
import { useContext, useState, type ReactNode } from "react";
import { SideSheet } from "../../shell/side-sheet";
import { PreviewIdentity } from "../preview-context";
import "./large-view.css";

/**
 * A block's large view: the button that opens it, and the dialog that draws
 * what the block has already read at the window's size. The dialog asks for
 * nothing: hand it the block's own data, never a second copy of the block.
 */
export function useLargeView() {
  const [opener, setOpener] = useState<HTMLElement | null>(null);
  return {
    opener,
    open: setOpener,
    close: () => {
      setOpener(null);
    },
  };
}
type Large = ReturnType<typeof useLargeView>;

/** Stands last in a block's row of controls; a picture of the page has none. */
export function LargeViewButton({
  large,
  disabled = false,
}: {
  large: Large;
  /** Until the block has something to show. */
  disabled?: boolean;
}) {
  if (useContext(PreviewIdentity) !== undefined) return null;
  return (
    <button
      type="button"
      data-large-view
      className="icon-button large-view-button"
      aria-label="View large"
      aria-haspopup="dialog"
      title="View large"
      disabled={disabled}
      onClick={(event) => {
        large.open(event.currentTarget);
      }}
    >
      <Maximize2 size={15} aria-hidden="true" />
    </button>
  );
}

export function LargeView({
  large,
  title,
  tools,
  children,
}: {
  large: Large;
  title: string;
  /** The block's own controls, beside Close. */
  tools?: ReactNode;
  children: ReactNode;
}) {
  if (large.opener === null) return null;
  return (
    <SideSheet
      large
      label={title}
      opener={large.opener}
      onClose={large.close}
      heading={
        <div className="flex min-w-0 items-center justify-between gap-3">
          <h2 className="min-w-0 font-display text-body font-semibold text-ink">
            {title}
          </h2>
          {tools}
        </div>
      }
    >
      <div className="large-view">{children}</div>
    </SideSheet>
  );
}
