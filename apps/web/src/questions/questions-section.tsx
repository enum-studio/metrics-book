import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { ApiError } from "../api/client";
import type { ResourceKind, ResourceRef } from "../shell/resource-kind";
import { dayHeading } from "../shell/dates";
import { LINK_CARD_TARGET, LinkCard } from "../shell/link-card";
import { ErrorState, Loading, RefusalState } from "../shell/states";
import { usePerson } from "../shell/use-person";
import { AskButton } from "./ask";
import {
  resourceQuestionsQuery,
  verifiedAnswersQuery,
  type QuestionKind,
  type ResourceCounts,
  type VerifiedAnswer,
} from "./data";
import { answerCount, StatusPill } from "./parts";

/** The id the header chip jumps to. */
export const QUESTIONS_SECTION = "questions";

/** A verified answer's text, who gave and verified it, and "edited" when its body changed after. */
function VerifiedAnswerItem({ answer }: { answer: VerifiedAnswer }) {
  return (
    <li
      data-verified-answer={answer.question_id}
      className="flex flex-col gap-1 border-l-2 border-better bg-better-soft p-3"
    >
      <Link
        to="/questions/$id"
        params={{ id: answer.question_id }}
        className="row-link font-medium"
      >
        {answer.question}
      </Link>
      <p className="max-w-(--measure) whitespace-pre-wrap">{answer.answer}</p>
      <span className="text-meta text-ink-muted">
        {answer.verified_by !== null &&
        answer.verified_by === answer.answered_by
          ? `Answered and verified by ${answer.verified_by}`
          : `${answer.answered_by ?? "Someone"} answered${answer.verified_by === null ? "" : `, ${answer.verified_by} verified it`}`}
        {` · ${dayHeading(answer.verified_at)}`}
        {answer.edited_at !== null && " · edited"}
      </span>
    </li>
  );
}

/** A resource kind the api takes a question on, or null for one it does not. */
export function questionKind(kind: ResourceKind): QuestionKind | null {
  return kind === "metric" ||
    kind === "dataset" ||
    kind === "page" ||
    kind === "report"
    ? kind
    : null;
}

/** "2 questions", from a resource's count. */
export function questionsCount(counts: ResourceCounts | undefined) {
  const total =
    counts === undefined ? 0 : counts.open + counts.answered + counts.verified;
  return total === 0
    ? null
    : `${String(total)} ${total === 1 ? "question" : "questions"}`;
}

/**
 * The Questions section of an Overview tab: verified answers first, then
 * the rest, and the way to ask the owner. The api shows a person only the
 * questions on resources they may see.
 */
export function QuestionsSection(props: ResourceRef) {
  const person = usePerson();
  const kind = questionKind(props.kind);
  const asks = person && kind !== null;
  const query = useQuery({
    ...resourceQuestionsQuery(kind ?? "metric", props.target),
    ...(asks ? {} : { enabled: false }),
  });
  const answers = useQuery({
    ...verifiedAnswersQuery(kind ?? "metric", props.target),
    ...(asks ? {} : { enabled: false }),
  });
  if (!asks) return null;
  const verified = answers.data?.answers ?? [];
  const withAnswer = new Set(verified.map((answer) => answer.question_id));
  // A question whose verified answer is printed above is not listed twice.
  const questions = (query.data?.questions ?? []).filter(
    (question) => !withAnswer.has(question.id),
  );
  const total = (query.data?.questions ?? []).length;
  return (
    <section
      id={QUESTIONS_SECTION}
      aria-labelledby="questions-heading"
      data-questions-section
      className="scroll-mt-4"
    >
      <div className="mb-2 flex items-center justify-between gap-3">
        <h2 id="questions-heading" className="section-title">
          Questions
          {total > 0 && <span className="tab-count">{total}</span>}
        </h2>
        <AskButton
          label="Ask the owner"
          target={{ kind, key: props.target, label: props.label }}
        />
      </div>
      {query.error instanceof ApiError && query.error.status === 403 ? (
        <RefusalState error={query.error} />
      ) : query.error ? (
        <ErrorState
          error={query.error}
          retry={() => {
            void query.refetch();
          }}
        />
      ) : query.isPending ? (
        <Loading what="questions" />
      ) : total === 0 ? (
        <p className="max-w-(--measure) text-ink-secondary">
          No one has asked about this yet. If the definition leaves something
          open, ask: the owner answers, and the answer stays here for the next
          person.
        </p>
      ) : (
        <div className="flex flex-col gap-3">
          {answers.error ? (
            <ErrorState
              error={answers.error}
              retry={() => {
                void answers.refetch();
              }}
            />
          ) : (
            verified.length > 0 && (
              <ul
                data-verified-answers
                aria-label="Verified answers"
                className="flex flex-col gap-2"
              >
                {verified.map((answer) => (
                  <VerifiedAnswerItem
                    key={answer.question_id}
                    answer={answer}
                  />
                ))}
              </ul>
            )
          )}
          {questions.length > 0 && (
            <ul className="divide-y divide-border rounded-card border border-border">
              {questions.map((question) => {
                return (
                  <LinkCard
                    as="li"
                    key={question.id}
                    data-question={question.id}
                    className="flex items-start justify-between gap-3 p-3 first:rounded-t-card last:rounded-b-card"
                  >
                    <span className="min-w-0">
                      <Link
                        to="/questions/$id"
                        params={{ id: question.id }}
                        className={`row-link font-medium ${LINK_CARD_TARGET}`}
                      >
                        {question.title}
                      </Link>
                      <span className="mt-0.5 block text-meta text-ink-muted">
                        {question.asked_by ?? "Someone"} ·{" "}
                        {answerCount(question.answer_count)}
                      </span>
                    </span>
                    <StatusPill status={question.status} />
                  </LinkCard>
                );
              })}
            </ul>
          )}
        </div>
      )}
    </section>
  );
}
