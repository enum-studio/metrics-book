import { CircleHelp } from "lucide-react";
import { useRef, useState, type ReactNode } from "react";
import { SideSheet } from "./side-sheet";
import "./hint.css";

/**
 * A title with one (?) beside it, which opens a sheet of what is known about
 * the thing the title names.
 */
export function AboutTitle({
  name,
  tip,
  about,
  children,
}: {
  name: string;
  /** What the pointer reads on the (?). */
  tip: string;
  /** What the sheet holds. */
  about: ReactNode;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  // Safari leaves a clicked button without focus, so the sheet is told where to return.
  const button = useRef<HTMLButtonElement>(null);
  return (
    <div className="hinted">
      {children}
      <span className="hint">
        <button
          ref={button}
          type="button"
          data-hint
          className="hint-button"
          aria-label={`About ${name}`}
          aria-haspopup="dialog"
          aria-expanded={open}
          title={tip}
          onClick={() => {
            setOpen(true);
          }}
        >
          <CircleHelp size={15} strokeWidth={1.75} aria-hidden="true" />
        </button>
      </span>
      {open && (
        <SideSheet
          label={`About ${name}`}
          heading="About this report"
          opener={button.current}
          onClose={() => {
            setOpen(false);
          }}
        >
          {about}
        </SideSheet>
      )}
    </div>
  );
}
