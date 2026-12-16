import { useQuery } from "@tanstack/react-query";
import { MessageCircleQuestionMark } from "lucide-react";
import { useRef, useState } from "react";
import type { ResourceRef } from "../shell/resource-kind";
import { SideSheet } from "../shell/side-sheet";
import { resourceCountQuery } from "./data";
import { QuestionsSection, questionKind } from "./questions-section";

/**
 * The Questions section behind a button, for a screen with nothing under it
 * to hold the section: an app that fills its page. It shows with no question
 * too, since it is the only way to ask one there.
 */
export function QuestionsButton(props: ResourceRef) {
  const kind = questionKind(props.kind);
  const button = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const count = useQuery({
    ...resourceCountQuery(kind ?? "metric", props.target),
    ...(kind === null ? { enabled: false } : {}),
  });
  if (kind === null) return null;
  const total =
    count.data === undefined
      ? 0
      : count.data.open + count.data.answered + count.data.verified;
  return (
    <>
      <button
        ref={button}
        type="button"
        className="mb-button"
        data-questions-button
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={total === 0 ? "Questions" : `Questions, ${String(total)}`}
        title={`Questions about ${props.label}`}
        onClick={() => {
          setOpen(true);
        }}
      >
        <MessageCircleQuestionMark size={16} aria-hidden="true" />
        {total > 0 && total}
      </button>
      {open && (
        <SideSheet
          label={`Questions about ${props.label}`}
          heading={props.label}
          opener={button.current}
          onClose={() => {
            setOpen(false);
          }}
        >
          <QuestionsSection {...props} />
        </SideSheet>
      )}
    </>
  );
}
