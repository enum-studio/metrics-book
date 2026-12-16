import { useQuery } from "@tanstack/react-query";
import { Link, useLocation, useNavigate } from "@tanstack/react-router";
import { CircleHelp } from "lucide-react";
import type { ResourceRef } from "../shell/resource-kind";
import { SideSheet } from "../shell/side-sheet";
import { usePerson } from "../shell/use-person";
import { resourceCountQuery } from "./data";
import {
  QUESTIONS_SECTION,
  questionKind,
  questionsCount,
  QuestionsSection,
} from "./questions-section";

/**
 * A page's questions behind a button, for a page with no room under it. The
 * address's `#questions` opens them, as it goes to the section elsewhere.
 */
export function QuestionsSheet(props: ResourceRef) {
  const person = usePerson();
  const kind = questionKind(props.kind);
  const count = useQuery({
    ...resourceCountQuery(kind ?? "metric", props.target),
    ...(person && kind !== null ? {} : { enabled: false }),
  });
  const open = useLocation({
    select: ({ hash }) => hash === QUESTIONS_SECTION,
  });
  const navigate = useNavigate();
  if (!person || kind === null) return null;
  return (
    <>
      <Link
        to="."
        search
        hash={QUESTIONS_SECTION}
        resetScroll={false}
        className="mb-button"
        aria-haspopup="dialog"
        data-questions-chip
      >
        <CircleHelp size={16} aria-hidden="true" />
        <span className="button-words">
          {questionsCount(count.data) ?? "Questions"}
        </span>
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
