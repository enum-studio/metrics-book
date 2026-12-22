import { Maximize2 } from "lucide-react";
import { useContext, useState, type ReactNode } from "react";
import { SideSheet } from "../../shell/side-sheet";
import { PageFailures } from "../failures";
import { FullFigures } from "./figure";
import { Presenting, PreviewIdentity } from "../preview-context";
import "./large-view.css";

/**
 * A block's large view: the button that opens it, and the dialog that draws
 * what the block has already read at the window's size. A picture of the page
 * offers none, nor does a presentation: that is the page at its largest
 * already, and Escape leaves it.
 */
export function useLargeView() {
  const preview = useContext(PreviewIdentity);
  const offered = !useContext(Presenting) && preview === undefined;
  const [open, setOpen] = useState(false);
  // The button as it stands now: a block that fails and recovers draws a new
  // one, and focus goes back to that.
  const [button, setButton] = useState<HTMLElement | null>(null);
  return { offered, open, setOpen, button, setButton };
}
const unreported = () => undefined;
type Large = ReturnType<typeof useLargeView>;

/** Stands last in a block's row of controls. */
export function LargeViewButton({
  large,
  disabled = false,
}: {
  large: Large;
  /** Until the block has something to show. */
  disabled?: boolean;
}) {
  if (!large.offered) return null;
  return (
    <button
      ref={large.setButton}
      type="button"
      data-large-view
      className="icon-button large-view-button"
      aria-label="View large"
      aria-haspopup="dialog"
      title="View large"
      // Not `disabled`, which could not take focus back when the dialog
      // closes over a block that is reading.
      aria-disabled={disabled}
      onClick={() => {
        if (!disabled) large.setOpen(true);
      }}
    >
      <Maximize2 size={15} aria-hidden="true" />
    </button>
  );
}

/**
 * A block drawn twice from one read: in its place, and whole in the dialog
 * once that is open. Return it for every state of the block, loading and
 * failures too, so the dialog stays open while the block changes.
 */
export function LargeBlock({
  large,
  title,
  tools,
  children,
}: {
  large: Large;
  title: string;
  /** The block's own controls, beside Close. */
  tools?: ReactNode;
  children: (whole: boolean) => ReactNode;
}) {
  return (
    <>
      {children(false)}
      {large.open && (
        <SideSheet
          large
          label={title}
          opener={large.button}
          onClose={() => {
            large.setOpen(false);
          }}
          heading={
            // On a phone, controls that leave the title no room go under it.
            <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-2">
              <h2 className="min-w-0 flex-[1_1_10rem] font-display text-body font-semibold text-ink">
                {title}
              </h2>
              {tools}
            </div>
          }
        >
          {/* The block in the page reports its failure; its copy does not. */}
          <PageFailures value={unreported}>
            <FullFigures value={true}>
              <div className="large-view">{children(true)}</div>
            </FullFigures>
          </PageFailures>
        </SideSheet>
      )}
    </>
  );
}
