import { useEffect, useId, useRef, type ReactNode } from "react";
import { SideSheet } from "../shell/side-sheet";
import { BUTTON, PRIMARY, Refused } from "./ui";

/** What a form asks or tells after it was sent, in the form's own place. */
export type Step = {
  title: string;
  /** What the button that goes on says. Left out, the step only tells something. */
  submit?: string;
  onSubmit?: () => void;
  onBack: () => void;
  body: ReactNode;
};

/** The two answers to a question, the one that does it last. */
function Answers({
  leave,
  onLeave,
  held = false,
  submit,
  form,
  disabled,
}: {
  leave: string;
  onLeave: () => void;
  /** Leaving waits too. */
  held?: boolean;
  submit: string | undefined;
  form: string;
  disabled: boolean;
}) {
  return (
    <div className="flex w-full min-w-0 flex-col-reverse gap-2 sm:flex-row sm:justify-end">
      <button
        type="button"
        className={submit === undefined ? PRIMARY : BUTTON}
        disabled={held}
        onClick={onLeave}
      >
        {leave}
      </button>
      {submit !== undefined && (
        <button
          type="submit"
          form={form}
          className={`${PRIMARY} min-w-0`}
          disabled={disabled}
        >
          <span className="truncate">{submit}</span>
        </button>
      )}
    </div>
  );
}

/**
 * One question or one form in the middle of the window. Its buttons stay at
 * its foot, so nothing moves under the pointer while it is filled in.
 */
export function Modal({
  title,
  submit,
  pending = false,
  checking = false,
  disabled = false,
  destructive = false,
  error = null,
  cancel,
  aside,
  step = null,
  onSubmit,
  onClose,
  children,
}: {
  title: string;
  /** What the button that does it says. Left out, the modal only tells something. */
  submit?: string;
  pending?: boolean;
  /**
   * Something is asked before the change is made. The button keeps its own
   * colours and says so; the form takes no second press meanwhile.
   */
  checking?: boolean;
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
  /**
   * The second step of the same modal, which takes the form's place. The form
   * stays as it was filled in, out of sight, and going back shows it again.
   */
  step?: Step | null;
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
  const heading = useRef<HTMLHeadingElement>(null);
  const asked = useRef<HTMLButtonElement>(null);
  const question = useRef<HTMLFormElement>(null);
  const at = step?.title;
  const was = useRef(at);
  // The focus goes to what is new, and on the way back to the button that asked.
  useEffect(() => {
    if (was.current === at) return;
    was.current = at;
    if (at === undefined) {
      asked.current?.focus();
      return;
    }
    // The form may have been scrolled to its foot.
    const body = question.current?.parentElement;
    if (body) body.scrollTop = 0;
    heading.current?.focus({ preventScroll: true });
  }, [at]);
  const refusal = error !== null && (
    <div ref={said}>
      <Refused error={error} />
    </div>
  );
  return (
    <SideSheet
      label={at ?? title}
      heading={
        <h2
          ref={heading}
          tabIndex={-1}
          className="section-title outline-none [overflow-wrap:anywhere]"
        >
          {at ?? title}
        </h2>
      }
      // A form that turns into its result takes the focus along.
      focusKey={title}
      opener={null}
      dialog
      below={cancel !== undefined}
      onClose={onClose}
      footer={
        step !== null ? (
          <Answers
            leave="Back"
            onLeave={step.onBack}
            held={pending}
            submit={step.submit}
            form={`${id}-step`}
            disabled={pending}
          />
        ) : cancel !== undefined ? (
          <Answers
            leave={cancel}
            onLeave={onClose}
            submit={submit}
            form={id}
            disabled={pending || disabled}
          />
        ) : submit === undefined ? (
          <button type="button" className={PRIMARY} onClick={onClose}>
            Done
          </button>
        ) : (
          <>
            <button
              ref={asked}
              type="submit"
              form={id}
              className={destructive ? `${BUTTON} destructive` : PRIMARY}
              disabled={(pending && !checking) || disabled}
              aria-busy={checking || undefined}
            >
              {checking ? "Checking…" : submit}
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
        hidden={step !== null}
        className="flex flex-col gap-4"
        onSubmit={(event) => {
          event.preventDefault();
          if (!pending && !disabled)
            onSubmit?.(new FormData(event.currentTarget));
        }}
      >
        {children}
        {step === null && refusal}
      </form>
      {step !== null && (
        <form
          ref={question}
          id={`${id}-step`}
          className="flex flex-col gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            if (!pending) step.onSubmit?.();
          }}
        >
          {step.body}
          {refusal}
        </form>
      )}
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
