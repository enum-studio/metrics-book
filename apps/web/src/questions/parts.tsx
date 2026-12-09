import { AnswerLink } from "../shell/ui";
import { Link } from "@tanstack/react-router";
import { Check } from "lucide-react";
import { DataRow, DataTable } from "../shell/data-table";
import { dayHeading } from "../shell/dates";
import type { QuestionStatus, QuestionSummary } from "./data";

const STATUS: Record<QuestionStatus, string> = {
  open: "Open",
  answered: "Answered",
  verified: "Verified",
};

/** Open, Answered or Verified; an open question is not bad news, so only a verified one takes a colour, with a check so colour is never the only sign. */
export function StatusPill({ status }: { status: QuestionStatus }) {
  return (
    <span
      className={
        status === "verified"
          ? "badge gap-1 bg-better-soft text-better"
          : "badge"
      }
      data-question-status={status}
    >
      {status === "verified" && <Check size={12} aria-hidden="true" />}
      {STATUS[status]}
    </span>
  );
}

/** "asked through Claude" for a question an agent filed; a plain label, not proof. */
export function askedVia(question: {
  asked_via: QuestionSummary["asked_via"];
  asked_client: string | null;
}): string | null {
  if (question.asked_via !== "mcp") return null;
  return question.asked_client === null
    ? "through an agent"
    : `through ${question.asked_client}`;
}

export function answerCount(count: number): string {
  return count === 0
    ? "No answer yet"
    : `${String(count)} ${count === 1 ? "answer" : "answers"}`;
}

/** Where a question's resource is: the api's own link, which the SPA serves. */
export function ResourceLink({
  resource,
}: {
  resource: QuestionSummary["resource"];
}) {
  return (
    <AnswerLink href={resource.href} className="link" title={resource.key}>
      {resource.label}
    </AnswerLink>
  );
}

/** Questions as rows: a table where there is room, a card per row on a phone. */
export function QuestionsTable({
  label,
  questions,
  byYou = false,
}: {
  label: string;
  questions: readonly QuestionSummary[];
  /** Every row was asked by the viewer, so the Asked by column adds nothing and the date carries how it was asked. */
  byYou?: boolean;
}) {
  return (
    <DataTable
      label={label}
      head={
        byYou
          ? ["Question", "About", "Asked", "Answers", "Status"]
          : ["Question", "About", "Asked by", "Asked", "Answers", "Status"]
      }
    >
      {questions.map((question) => {
        const via = askedVia(question);
        return (
          <DataRow
            key={question.id}
            linked
            cells={[
              <Link
                key="title"
                to="/questions/$id"
                params={{ id: question.id }}
                className="row-link font-medium"
              >
                {question.title}
              </Link>,
              <ResourceLink key="on" resource={question.resource} />,
              ...(byYou
                ? [
                    `${dayHeading(question.created_at)}${via === null ? "" : ` ${via}`}`,
                  ]
                : [
                    `${question.asked_by ?? "Someone"}${via === null ? "" : ` ${via}`}`,
                    dayHeading(question.created_at),
                  ]),
              answerCount(question.answer_count),
              <StatusPill key="status" status={question.status} />,
            ]}
          />
        );
      })}
    </DataTable>
  );
}
