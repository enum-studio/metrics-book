import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { getRouteApi, Link, useNavigate } from "@tanstack/react-router";
import { Check, Clock, FileText } from "lucide-react";
import { useId, useState } from "react";
import { Refused } from "../admin/ui";
import { AnswerLink } from "../shell/ui";
import { api, ApiError, read } from "../api/client";
import { DetailColumns } from "../shell/page";
import { dayHeading } from "../shell/dates";
import { sentence } from "../shell/text";
import { ErrorState, Loading, RefusalState } from "../shell/states";
import {
  invalidateQuestions,
  questionQuery,
  type Question,
  type QuestionAnswer,
} from "./data";
import { askedVia, StatusPill } from "./parts";

/** One write to a question; the page refetches what it changed. */
function useWrite<T>(run: (input: T) => Promise<unknown>, after?: () => void) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: run,
    onSuccess: async () => {
      await invalidateQuestions(client);
      after?.();
    },
  });
}

function EditAnswer({
  answer,
  onDone,
}: {
  answer: QuestionAnswer;
  onDone: () => void;
}) {
  const [body, setBody] = useState(answer.body);
  const id = useId();
  const save = useWrite(
    (text: string) =>
      read(
        api.PATCH("/api/v1/answers/{id}", {
          params: { path: { id: answer.id } },
          body: { body: text },
        }),
      ),
    onDone,
  );
  return (
    <form
      className="flex flex-col gap-2"
      onSubmit={(event) => {
        event.preventDefault();
        if (body.trim() !== "") save.mutate(body.trim());
      }}
    >
      <label htmlFor={id} className="sr-only">
        Edit your answer
      </label>
      <textarea
        id={id}
        className="field h-auto w-full py-1"
        rows={3}
        value={body}
        onChange={(event) => {
          setBody(event.target.value);
        }}
      />
      <Refused error={save.error} />
      <div className="flex gap-2">
        <button
          type="submit"
          className="mb-button primary"
          disabled={save.isPending}
        >
          Save
        </button>
        <button type="button" className="mb-button" onClick={onDone}>
          Cancel
        </button>
      </div>
    </form>
  );
}

function AnswerItem({ answer }: { answer: QuestionAnswer }) {
  const [editing, setEditing] = useState(false);
  const verify = useWrite((verified: boolean) =>
    verified
      ? read(
          api.POST("/api/v1/answers/{id}/verify", {
            params: { path: { id: answer.id } },
          }),
        )
      : read(
          api.DELETE("/api/v1/answers/{id}/verify", {
            params: { path: { id: answer.id } },
          }),
        ),
  );
  const remove = useWrite(() =>
    read(
      api.DELETE("/api/v1/answers/{id}", {
        params: { path: { id: answer.id } },
      }),
    ),
  );
  return (
    <li
      data-answer={answer.id}
      data-verified={answer.verified || undefined}
      className={`flex flex-col gap-2 rounded-card border p-4 ${answer.verified ? "border-better bg-better-soft" : "border-border"}`}
    >
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <strong>{answer.author ?? "Someone"}</strong>
        <span className="text-meta text-ink-muted">
          {dayHeading(answer.created_at)}
          {answer.edited_at !== null && " (edited)"}
        </span>
        {answer.verified && (
          <span className="badge gap-1 bg-better-soft text-better">
            <Check size={12} aria-hidden="true" />
            Verified answer
          </span>
        )}
      </div>
      {editing ? (
        <EditAnswer
          answer={answer}
          onDone={() => {
            setEditing(false);
          }}
        />
      ) : (
        <p className="max-w-(--measure) whitespace-pre-wrap">{answer.body}</p>
      )}
      <Refused error={verify.error ?? remove.error} />
      {!editing && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
          {answer.can_verify && !answer.verified && (
            <button
              type="button"
              className="mb-button"
              disabled={verify.isPending}
              onClick={() => {
                verify.mutate(true);
              }}
            >
              <Check size={14} aria-hidden="true" />
              Mark as the answer
            </button>
          )}
          {answer.can_verify && answer.verified && (
            <button
              type="button"
              className="mb-button"
              disabled={verify.isPending}
              onClick={() => {
                verify.mutate(false);
              }}
            >
              Unmark as the answer
            </button>
          )}
          {answer.can_edit && (
            <button
              type="button"
              className="link"
              onClick={() => {
                setEditing(true);
              }}
            >
              Edit
            </button>
          )}
          {answer.can_delete && (
            <button
              type="button"
              className="link"
              disabled={remove.isPending}
              onClick={() => {
                remove.mutate(undefined);
              }}
            >
              Delete answer
            </button>
          )}
        </div>
      )}
    </li>
  );
}

function ReplyForm({ question }: { question: Question }) {
  const [body, setBody] = useState("");
  const id = useId();
  const post = useWrite(
    (text: string) =>
      read(
        api.POST("/api/v1/questions/{id}/answers", {
          params: { path: { id: question.id } },
          body: { body: text },
        }),
      ),
    () => {
      setBody("");
    },
  );
  return (
    <form
      className="panel flex flex-col gap-2"
      data-reply-form
      onSubmit={(event) => {
        event.preventDefault();
        if (body.trim() !== "") post.mutate(body.trim());
      }}
    >
      <label htmlFor={id} className="text-meta text-ink-muted">
        Your answer
      </label>
      <textarea
        id={id}
        className="field h-auto w-full py-1"
        rows={3}
        value={body}
        placeholder="Answer in plain words."
        onChange={(event) => {
          setBody(event.target.value);
        }}
      />
      <Refused error={post.error} />
      <div className="flex justify-end">
        <button
          type="submit"
          className="mb-button primary"
          disabled={post.isPending}
        >
          Post answer
        </button>
      </div>
    </form>
  );
}

function Docs({ question }: { question: Question }) {
  const request = useWrite(() =>
    read(
      api.POST("/api/v1/questions/{id}/docs", {
        params: { path: { id: question.id } },
      }),
    ),
  );
  const close = useWrite(() =>
    read(
      api.POST("/api/v1/questions/{id}/docs/close", {
        params: { path: { id: question.id } },
      }),
    ),
  );
  if (question.status !== "verified") return null;
  const { permissions } = question;
  if (question.docs_state === "closed")
    return (
      <p
        data-docs="closed"
        className="flex items-center gap-2 rounded-card border border-border p-3 text-ink-secondary"
      >
        <Check size={14} aria-hidden="true" />
        <span>
          In the docs
          {question.docs_closed_by?.startsWith("commit:")
            ? ` since commit ${question.docs_closed_by.slice(7, 14)}`
            : ""}
          .
        </span>
      </p>
    );
  if (question.docs_state === "requested")
    return (
      <div
        data-docs="requested"
        className="flex flex-wrap items-center gap-2 rounded-card border border-border p-3"
      >
        <Clock size={14} aria-hidden="true" />
        <span className="min-w-0 flex-1">
          <strong>Waiting for the docs.</strong> It is on the quality list as a
          gap.
        </span>
        {permissions.can_close_docs && (
          <button
            type="button"
            className="mb-button"
            disabled={close.isPending}
            onClick={() => {
              close.mutate(undefined);
            }}
          >
            Mark as done
          </button>
        )}
        <Refused error={close.error} />
      </div>
    );
  if (!permissions.can_request_docs) return null;
  return (
    <div
      data-docs="none"
      className="flex flex-wrap items-center gap-2 rounded-card border border-border p-3"
    >
      <span className="min-w-0 flex-1">
        <strong>Does this belong in the definition?</strong> If the next person
        would ask the same, put it in the docs: it becomes a gap an agent fixes
        in a pull request.
      </span>
      <button
        type="button"
        className="mb-button"
        disabled={request.isPending}
        onClick={() => {
          request.mutate(undefined);
        }}
      >
        <FileText size={14} aria-hidden="true" />
        Belongs in the docs
      </button>
      <Refused error={request.error} />
    </div>
  );
}

function EditQuestion({
  question,
  onDone,
}: {
  question: Question;
  onDone: () => void;
}) {
  const [title, setTitle] = useState(question.title);
  const [body, setBody] = useState(question.body ?? "");
  const ids = { title: useId(), body: useId() };
  const save = useWrite(
    () =>
      read(
        api.PATCH("/api/v1/questions/{id}", {
          params: { path: { id: question.id } },
          body: { title: title.trim(), body: body.trim() || null },
        }),
      ),
    onDone,
  );
  return (
    <form
      className="flex flex-col gap-2"
      onSubmit={(event) => {
        event.preventDefault();
        if (title.trim() !== "") save.mutate(undefined);
      }}
    >
      <label htmlFor={ids.title} className="text-meta text-ink-muted">
        Your question
      </label>
      <input
        id={ids.title}
        className="field w-full"
        value={title}
        onChange={(event) => {
          setTitle(event.target.value);
        }}
      />
      <label htmlFor={ids.body} className="text-meta text-ink-muted">
        More detail
      </label>
      <textarea
        id={ids.body}
        className="field h-auto w-full py-1"
        rows={3}
        value={body}
        onChange={(event) => {
          setBody(event.target.value);
        }}
      />
      <Refused error={save.error} />
      <div className="flex gap-2">
        <button
          type="submit"
          className="mb-button primary"
          disabled={save.isPending}
        >
          Save
        </button>
        <button type="button" className="mb-button" onClick={onDone}>
          Cancel
        </button>
      </div>
    </form>
  );
}

export function QuestionView({ question }: { question: Question }) {
  const navigate = useNavigate();
  const [editing, setEditing] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const remove = useWrite(
    () =>
      read(
        api.DELETE("/api/v1/questions/{id}", {
          params: { path: { id: question.id } },
        }),
      ),
    () => {
      void navigate({ to: "/questions", search: { tab: "all" } });
    },
  );
  const via = askedVia(question);
  const { permissions } = question;
  return (
    <>
      <nav aria-label="Breadcrumb" className="mb-3 text-ink-muted">
        <Link
          to="/questions"
          search={{ tab: "you" }}
          className="hover:text-ink hover:underline"
        >
          Questions
        </Link>
      </nav>
      <h1 className="page-title">{question.title}</h1>
      <p className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-ink-secondary">
        <StatusPill status={question.status} />
        <span data-asked-by>
          Asked by {question.asked_by ?? "someone"}
          {via === null ? "" : ` ${via}`} · {dayHeading(question.created_at)}
        </span>
      </p>
      <DetailColumns
        sideLabel="About this question"
        main={
          <>
            {editing ? (
              <EditQuestion
                question={question}
                onDone={() => {
                  setEditing(false);
                }}
              />
            ) : (
              question.body !== null && (
                <p className="max-w-(--measure) whitespace-pre-wrap">
                  {question.body}
                </p>
              )
            )}
            <section aria-label="Answers">
              <h2 className="section-title mb-2">
                {question.answers.length === 0 ? (
                  "No answer yet"
                ) : (
                  <>
                    Answers
                    <span className="tab-count">{question.answers.length}</span>
                  </>
                )}
              </h2>
              {question.answers.length > 0 && (
                <ul className="flex flex-col gap-3">
                  {question.answers.map((answer) => (
                    <AnswerItem key={answer.id} answer={answer} />
                  ))}
                </ul>
              )}
            </section>
            <Docs question={question} />
            {permissions.can_answer && <ReplyForm question={question} />}
            <Refused error={remove.error} />
            {(permissions.can_edit || permissions.can_delete) && !editing && (
              <div className="flex flex-wrap gap-2">
                {permissions.can_edit && (
                  <button
                    type="button"
                    className="mb-button"
                    onClick={() => {
                      setEditing(true);
                    }}
                  >
                    Edit question
                  </button>
                )}
                {permissions.can_delete &&
                  (confirm ? (
                    <button
                      type="button"
                      className="mb-button"
                      disabled={remove.isPending}
                      onClick={() => {
                        remove.mutate(undefined);
                      }}
                    >
                      Delete for everyone?
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="mb-button"
                      onClick={() => {
                        setConfirm(true);
                      }}
                    >
                      Delete question
                    </button>
                  ))}
              </div>
            )}
          </>
        }
        side={
          <dl className="facts">
            <div>
              <dt>About</dt>
              <dd>
                <AnswerLink
                  href={question.resource.href}
                  className="link"
                  title={question.resource.key}
                >
                  {question.resource.label}
                </AnswerLink>
              </dd>
            </div>
            <div>
              <dt>Goes to</dt>
              <dd data-routed-to={question.routed_to.kind}>
                {question.routed_to.kind === "team" ? (
                  <span title={question.routed_to.label}>
                    {sentence(question.routed_to.label)}
                  </span>
                ) : (
                  question.routed_to.label
                )}
                <span className="mt-0.5 block text-meta text-ink-muted">
                  {question.routing_reason}
                </span>
              </dd>
            </div>
          </dl>
        }
      />
    </>
  );
}

export default function QuestionPage() {
  const { id } = getRouteApi("/shell/notree/questions/$id").useParams();
  const query = useQuery(questionQuery(id));
  if (query.error instanceof ApiError && query.error.status === 404)
    return (
      <>
        <h1 className="page-title">Question not found</h1>
        <p className="page-note">
          It was deleted, or you may not see what it is about.
        </p>
        <Link
          to="/questions"
          search={{ tab: "all" }}
          className="mb-button mt-4"
        >
          All questions
        </Link>
      </>
    );
  if (query.error instanceof ApiError && query.error.status === 403)
    return <RefusalState error={query.error} />;
  if (query.error)
    return (
      <ErrorState
        error={query.error}
        retry={() => {
          void query.refetch();
        }}
      />
    );
  if (!query.data) return <Loading what="the question" />;
  return <QuestionView question={query.data} />;
}
