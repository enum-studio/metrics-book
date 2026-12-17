import { useId, type ReactNode } from "react";
import { SideSheet } from "../shell/side-sheet";
import { BUTTON, PRIMARY, Refused } from "./ui";

/**
 * One question or one form in the middle of the window. Its buttons stay at
 * its foot, so nothing moves under the pointer while it is filled in.
 */
export function Modal({
  title,
  submit,
  pending = false,
  disabled = false,
  destructive = false,
  error = null,
  aside,
  onSubmit,
  onClose,
  children,
}: {
  title: string;
  /** What the button that does it says. Left out, the modal only tells something. */
  submit?: string;
  pending?: boolean;
  disabled?: boolean;
  destructive?: boolean;
  error?: Error | null;
  /** An action apart from the form's own, at the far end of the foot. */
  aside?: ReactNode;
  onSubmit?: (data: FormData) => void;
  onClose: () => void;
  children?: ReactNode;
}) {
  const id = useId();
  return (
    <SideSheet
      label={title}
      heading={
        <h2 className="section-title [overflow-wrap:anywhere]">{title}</h2>
      }
      // A form that turns into its result takes the focus along.
      focusKey={title}
      opener={null}
      dialog
      onClose={onClose}
      footer={
        submit === undefined ? (
          <button type="button" className={PRIMARY} onClick={onClose}>
            Done
          </button>
        ) : (
          <>
            <button
              type="submit"
              form={id}
              className={destructive ? `${BUTTON} destructive` : PRIMARY}
              disabled={pending || disabled}
            >
              {submit}
            </button>
            <button type="button" className={BUTTON} onClick={onClose}>
              Cancel
            </button>
            {aside !== undefined && <span className="ml-auto">{aside}</span>}
          </>
        )
      }
    >
      <form
        id={id}
        className="flex flex-col gap-4"
        onSubmit={(event) => {
          event.preventDefault();
          if (!pending && !disabled)
            onSubmit?.(new FormData(event.currentTarget));
        }}
      >
        {children}
        <Refused error={error} />
      </form>
    </SideSheet>
  );
}

export function Labelled({
  label,
  children,
}: {
  label: string;
  children: ReactNode;
}) {
  return (
    <label className="flex flex-col gap-1">
      <span className="look-label text-label text-ink-secondary">{label}</span>
      {children}
    </label>
  );
}
