import { useQuery } from "@tanstack/react-query";
import { Link, useLocation, useNavigate } from "@tanstack/react-router";
import { MessageCircleQuestionMark } from "lucide-react";
import type { ResourceRef } from "../shell/resource-kind";
import { SideSheet } from "../shell/side-sheet";
import { resourceCountQuery } from "./data";
import {
  QUESTIONS_SECTION,
  questionKind,
  QuestionsSection,
} from "./questions-section";

/**
 * The Questions section behind a button, for a screen with nothing under it to
 * hold the section: a block that fills its page. The address's `#questions`
 * opens it, as it goes to the section elsewhere, so a link to the questions
 * works on both and Back closes it. The button shows with no question too,
 * since it is the only way to ask one there.
 */
export function QuestionsSheet(props: ResourceRef) {
  const kind = questionKind(props.kind);
  const count = useQuery({
    ...resourceCountQuery(kind ?? "metric", props.target),
    ...(kind === null ? { enabled: false } : {}),
  });
  const open = useLocation({
    select: ({ hash }) => hash === QUESTIONS_SECTION,
  });
  const navigate = useNavigate();
  if (kind === null) return null;
  const total =
    count.data === undefined
      ? 0
      : count.data.open + count.data.answered + count.data.verified;
  return (
    <>
      <Link
        to="."
        search
        hash={QUESTIONS_SECTION}
        resetScroll={false}
        className="mb-button"
        data-questions-button
        aria-haspopup="dialog"
        aria-label={total === 0 ? "Questions" : `Questions, ${String(total)}`}
        title={`Questions about ${props.label}`}
      >
        <MessageCircleQuestionMark size={16} aria-hidden="true" />
        {total > 0 && total}
      </Link>
      {open && (
        <SideSheet
          label={`Questions about ${props.label}`}
          heading={props.label}
          opener={null}
          onClose={() => {
            void navigate({
              to: ".",
              search: true,
              hash: "",
              replace: true,
              resetScroll: false,
            });
          }}
        >
          <QuestionsSection {...props} />
        </SideSheet>
      )}
    </>
  );
}
