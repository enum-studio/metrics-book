import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Sparkles } from "lucide-react";
import { lazy, type ReactNode, Suspense, useRef, useState } from "react";
import { ApiError } from "../../api/client";
import { brandQuery } from "../../shell/brand";
import { meQuery } from "../../shell/theme";
import {
  type AskAnswer,
  type AskUse,
  askUseQuery,
  type Prepared,
  preparedQuery,
  QUESTION_MOST,
  sendQuestion,
} from "./data";
import { AnswerHead, MetricLink } from "./parts";
import { askLabel, limitWords, sends, silent } from "./words";
import "./ask.css";

// Ask AI on the search page (docs/specs/2026-12-23-ask-in-search.md,
// decisions 1 to 3 and 7): a button that sends the typed question, and its
// answer above the results, which stay as they are.

type Asker = AskUse & { provider: NonNullable<AskUse["provider"]> };

/** What draws a page's blocks, fetched with the first question. */
const drawing = () => import("./drawn");
const Drawn = lazy(drawing);

/**
 * Draws nothing where the project has Ask AI off, where no policy lets this
 * person use it and where there is no key or no money to ask with. The key by
 * question drops an answer as soon as the question under it changes.
 */
export function AskPanel({ question }: { question: string }) {
  const me = useQuery(meQuery).data;
  const on = me?.ask_in_search === true;
  const { data: use } = useQuery({
    ...askUseQuery,
    enabled: on && question !== "",
  });
  const { data: prepared } = useQuery({
    ...preparedQuery,
    enabled: me?.kind === "anonymous",
  });
  if (prepared !== undefined && prepared.questions.length > 0)
    return <PreparedQuestions prepared={prepared} />;
  if (!on || question === "" || use === undefined) return null;
  const { provider } = use;
  if (provider === null || use.limit_micro_usd === 0) return null;
  return (
    <Asked
      key={question}
      question={question}
      use={{ ...use, provider }}
      name={me.ask_in_search_name}
    />
  );
}

function Asked({
  question,
  use,
  name,
}: {
  question: string;
  use: Asker;
  /** What the project calls the assistant. */
  name: string | undefined;
}) {
  const client = useQueryClient();
  const locale = useQuery(brandQuery).data?.locale ?? "en-GB";
  const section = useRef<HTMLElement>(null);
  const ask = useMutation({
    mutationFn: () => sendQuestion(question),
    onSettled: () => client.invalidateQueries({ queryKey: ["ask-use"] }),
  });
  // The control that was pressed goes away, so focus stays with the panel.
  const stay = () => section.current?.focus();
  const button = (
    <AskButton
      question={question}
      label={askLabel(name)}
      note={sends(use, locale, name)}
      onAsk={() => {
        ask.mutate();
        void drawing();
        stay();
      }}
    />
  );
  return (
    <section
      ref={section}
      tabIndex={-1}
      aria-label={askLabel(name)}
      className="ask mt-3"
    >
      {ask.isPending ? (
        <Waiting />
      ) : ask.isError ? (
        <Said
          heading={silent(name)}
          line={
            ask.error instanceof ApiError && ask.error.status === 429
              ? "You have asked several questions in a minute. Wait a moment, then ask again."
              : "Search still works."
          }
        >
          {button}
        </Said>
      ) : ask.data === undefined ? (
        button
      ) : (
        <Answer
          answer={ask.data}
          locale={locale}
          button={button}
          name={name}
          onClose={() => {
            ask.reset();
            stay();
          }}
        />
      )}
    </section>
  );
}

/**
 * The assistant of an open demo: a few questions, each with the answer the api
 * made for it. Nothing typed is sent, and it says so.
 */
function PreparedQuestions({
  prepared: { name, questions },
}: {
  prepared: Prepared;
}) {
  const locale = useQuery(brandQuery).data?.locale ?? "en-GB";
  const section = useRef<HTMLElement>(null);
  const [asked, setAsked] = useState<string>();
  const answer = questions.find(({ question }) => question === asked)?.answer;
  return (
    <section
      ref={section}
      tabIndex={-1}
      aria-label={askLabel(name)}
      className="ask mt-3"
    >
      <p className="flex items-center gap-2 font-semibold">
        <Sparkles size={16} strokeWidth={1.75} aria-hidden="true" />
        {askLabel(name)}
      </p>
      <div className="mt-2 flex flex-wrap gap-2">
        {questions.map(({ question }) => (
          <button
            key={question}
            type="button"
            className="mb-button ask-prepared"
            aria-pressed={question === asked}
            onClick={() => {
              setAsked(question);
              void drawing();
            }}
          >
            {question}
          </button>
        ))}
      </div>
      <p className="mt-1.5 text-meta text-ink-muted">
        {name} answers these questions in the demo. No AI is asked, and nothing
        you type is sent to one.
      </p>
      {answer !== undefined && (
        <div className="mt-4">
          <Answer
            key={asked}
            answer={answer}
            locale={locale}
            button={null}
            name={name}
            onClose={() => {
              setAsked(undefined);
              section.current?.focus();
            }}
          />
        </div>
      )}
    </section>
  );
}

function AskButton({
  question,
  label,
  note,
  onAsk,
}: {
  question: string;
  label: string;
  note: string;
  onAsk: () => void;
}) {
  const long = question.length > QUESTION_MOST;
  return (
    <>
      <button type="button" className="ask-row" disabled={long} onClick={onAsk}>
        <Sparkles size={16} strokeWidth={1.75} aria-hidden="true" />
        <span className="min-w-0 break-words">
          <span className="font-semibold">{label}</span> {question}
        </span>
      </button>
      <p className="mt-1.5 text-meta text-ink-muted">
        {long
          ? `A question can be at most ${String(QUESTION_MOST)} characters.`
          : note}
      </p>
    </>
  );
}

function Waiting() {
  return (
    <>
      <p className="ask-row" role="status">
        <Sparkles size={16} strokeWidth={1.75} aria-hidden="true" />
        <span>
          <span className="font-semibold">
            Looking for a chart that answers this
          </span>{" "}
          · up to 20 seconds
        </span>
      </p>
      <Shape />
    </>
  );
}

/** Where the answer's block will stand. */
function Shape() {
  return (
    <div className="mb-card mt-3 space-y-2" aria-hidden="true">
      <span className="skeleton h-4 w-2/5" />
      <span className="skeleton h-3.5" />
      <span className="skeleton h-3.5 w-4/5" />
      <span className="skeleton h-3.5 w-3/5" />
    </div>
  );
}

/** Nothing was drawn, in one sentence, and the button again where asking again may help. */
function Said({
  heading,
  line,
  children,
}: {
  heading: string;
  line: string;
  children?: ReactNode;
}) {
  return (
    <>
      <div role="status">
        <p className="font-semibold">{heading}</p>
        <p className="text-ink-secondary">{line}</p>
      </div>
      {children !== undefined && <div className="mt-2.5">{children}</div>}
    </>
  );
}

function Answer({
  answer,
  locale,
  button,
  name,
  onClose,
}: {
  answer: AskAnswer;
  locale: string;
  button: ReactNode;
  name: string | undefined;
  onClose: () => void;
}) {
  switch (answer.outcome) {
    case "found":
    case "made":
      return (
        <Suspense fallback={<Shape />}>
          <Drawn answer={answer} onClose={onClose} />
        </Suspense>
      );
    case "none":
      return <Nothing answer={answer} onClose={onClose} />;
    case "limit":
      return <Said {...limitWords(answer, locale)} />;
    case "in_flight":
      return (
        <Said
          heading="Your earlier question is still being answered."
          line="Ask again in a moment."
        >
          {button}
        </Said>
      );
    default:
      return (
        <Said heading={silent(name)} line="Search still works.">
          {button}
        </Said>
      );
  }
}

function Nothing({
  answer: { banner, open = [] },
  onClose,
}: {
  answer: AskAnswer;
  onClose: () => void;
}) {
  return (
    <>
      <AnswerHead onClose={onClose}>
        <span className="font-semibold">
          {banner?.heading ?? "Your data cannot answer this."}
        </span>
      </AnswerHead>
      {banner?.lines.map((line) => (
        <p key={line} className="text-ink-secondary">
          {line}
        </p>
      ))}
      {open.length > 0 && (
        <>
          <p className="mt-3 text-ink-secondary">Worth opening</p>
          <div className="mt-2 flex flex-wrap gap-2">
            {open.map((name) => (
              <MetricLink key={name} name={name} />
            ))}
          </div>
        </>
      )}
    </>
  );
}
