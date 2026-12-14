import { CircleHelp } from "lucide-react";
import { useReveal } from "./reveal";

/** An explanation behind a question mark. Screen readers get its text as the button's name. */
export function Hint({ text }: { text: string }) {
  const { open, ref, handlers } = useReveal<HTMLButtonElement>();
  return (
    <span className="relative inline-flex">
      <button
        ref={ref}
        type="button"
        data-hint
        className="inline-flex size-6 items-center justify-center rounded text-ink-muted"
        {...handlers}
      >
        <CircleHelp size={15} strokeWidth={1.75} aria-hidden="true" />
        <span className="sr-only">{text}</span>
      </button>
      {open && (
        <span
          aria-hidden="true"
          data-hint-text
          className="mb-tooltip absolute top-full left-0 z-20 mt-1 w-72 max-w-[80vw] text-left text-ui whitespace-normal"
        >
          {text}
        </span>
      )}
    </span>
  );
}
