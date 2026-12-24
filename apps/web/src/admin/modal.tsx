import { useEffect, useId, useRef, type ReactNode } from "react";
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
  cancel,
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
  /**
   * What leaving things as they are is called, for a question about something
   * that runs. The question then comes from below on a phone, and its two answers
   * stand at the end of the foot, the one that does it last. Without `submit`
   * it is the only button of something told there.
   */
  cancel?: string;
  /** An action apart from the form's own, at the far end of the foot. */
  aside?: ReactNode;
  onSubmit?: (data: FormData) => void;
  onClose: () => void;
  children?: ReactNode;
}) {
  const id = useId();
  const said = useRef<HTMLDivElement>(null);
  // A long form scrolls: what refused it is brought to where it was pressed.
  useEffect(() => {
    said.current?.scrollIntoView({ block: "nearest" });
  }, [error]);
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
      below={cancel !== undefined}
      onClose={onClose}
      footer={
        cancel !== undefined ? (
          <div className="flex w-full min-w-0 flex-col-reverse gap-2 sm:flex-row sm:justify-end">
            <button
              type="button"
              className={submit === undefined ? PRIMARY : BUTTON}
              onClick={onClose}
            >
              {cancel}
            </button>
            {submit !== undefined && (
              <button
                type="submit"
                form={id}
                className={`${PRIMARY} min-w-0`}
                disabled={pending || disabled}
              >
                <span className="truncate">{submit}</span>
              </button>
            )}
          </div>
        ) : submit === undefined ? (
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
        {error !== null && (
          <div ref={said}>
            <Refused error={error} />
          </div>
        )}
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
