import { useQuery } from "@tanstack/react-query";
import { CircleHelp } from "lucide-react";
import type { ResourceRef } from "../shell/resource-kind";
import { resourceCountQuery } from "./data";
import { QUESTIONS_SECTION, questionKind } from "./questions-section";

/**
 * The header's "2 questions" chip (spec S3). It says nothing while there are
 * none or the count is not there: the Questions section below, which every
 * kind that takes questions shows, is the place to read and to ask.
 */
export function QuestionsChip(props: ResourceRef) {
  const kind = questionKind(props.kind);
  const count = useQuery({
    ...resourceCountQuery(kind ?? "metric", props.target),
    // Only a kind that takes questions asks; the client's own default holds otherwise.
    ...(kind === null ? { enabled: false } : {}),
  });
  if (kind === null || count.data === undefined) return null;
  const total = count.data.open + count.data.answered + count.data.verified;
  if (total === 0) return null;
  const words = `${String(total)} ${total === 1 ? "question" : "questions"}`;
  return (
    <a
      href={`#${QUESTIONS_SECTION}`}
      className="badge gap-1 hover:underline"
      data-questions-chip
      title={`Questions about ${props.label}`}
    >
      <CircleHelp size={14} aria-hidden="true" />
      {words}
    </a>
  );
}
