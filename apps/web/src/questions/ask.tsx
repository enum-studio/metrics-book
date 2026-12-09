import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { Check, CircleHelp, Plus } from "lucide-react";
import { useId, useRef, useState } from "react";
import { Refused } from "../admin/ui";
import { treeQuery } from "../api/catalog";
import { api, read } from "../api/client";
import { Popover } from "../shell/popover";
import { readable, sentence } from "../shell/text";
import {
  invalidateQuestions,
  verifiedAnswersQuery,
  type QuestionKind,
} from "./data";

export type AskTarget = { kind: QuestionKind; key: string; label: string };

/** "metric:shop.sales" read back as a target, for the picker's values. */
const encode = (kind: QuestionKind, key: string) => `${kind}:${key}`;

/** Where a question can go when the form is not opened from a resource: a metric or a dataset. */
function useTargets(enabled: boolean) {
  const tree = useQuery({ ...treeQuery, enabled });
  const targets: AskTarget[] = [];
  for (const domain of tree.data?.domains ?? [])
    for (const metric of domain.metrics)
      targets.push({
        kind: "metric",
        key: `${metric.dataset}.${metric.name}`,
        label: metric.label ?? sentence(readable(metric.name)),
      });
  for (const dataset of tree.data?.datasets ?? [])
    targets.push({
      kind: "dataset",
      key: dataset.name,
      label: dataset.label ?? sentence(readable(dataset.name)),
    });
  return { targets, query: tree };
}

function AnsweredBefore({ target }: { target: AskTarget }) {
  const before = useQuery(verifiedAnswersQuery(target.kind, target.key));
  const found = (before.data?.answers ?? []).slice(0, 3);
  if (found.length === 0) return null;
  return (
    <div data-answered-before className="flex flex-col gap-1">
      <p className="text-meta text-ink-muted">Answered before</p>
      {found.map((answer) => (
        <Link
          key={answer.question_id}
          to="/questions/$id"
          params={{ id: answer.question_id }}
          className="opt-row"
        >
          <Check size={14} aria-hidden="true" />
          <span>{answer.question}</span>
        </Link>
      ))}
    </div>
  );
}

/**
 * The ask form: a title, an optional body, and the verified answers already
 * on the same resource so a person can read before posting. With no
 * `target` it asks which metric or dataset the question is about.
 */
export function AskForm({
  target,
  onDone,
}: {
  target?: AskTarget;
  onDone: () => void;
}) {
  const client = useQueryClient();
  const navigate = useNavigate();
  const ids = { about: useId(), title: useId(), body: useId() };
  const { targets, query } = useTargets(target === undefined);
  const [picked, setPicked] = useState<string>("");
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const chosen =
    target ??
    targets.find((each) => encode(each.kind, each.key) === picked) ??
    targets[0];
  const ask = useMutation({
    mutationFn: (about: AskTarget) =>
      read(
        api.POST("/api/v1/questions", {
          body: {
            resource_kind: about.kind,
            resource_key: about.key,
            title: title.trim(),
            body: body.trim() === "" ? undefined : body.trim(),
          },
        }),
      ),
    onSuccess: async (question) => {
      await invalidateQuestions(client);
      onDone();
      await navigate({ to: "/questions/$id", params: { id: question.id } });
    },
  });
  const submit = (event: React.SubmitEvent) => {
    event.preventDefault();
    if (chosen === undefined || title.trim() === "") return;
    ask.mutate(chosen);
  };
  return (
    <form
      className="flex w-full min-w-0 flex-col gap-3"
      onSubmit={submit}
      data-ask-form
    >
      {target === undefined ? (
        <div className="flex flex-col gap-1">
          <label htmlFor={ids.about} className="text-meta text-ink-muted">
            About
          </label>
          <select
            id={ids.about}
            className="field"
            value={chosen === undefined ? "" : encode(chosen.kind, chosen.key)}
            onChange={(event) => {
              setPicked(event.target.value);
            }}
          >
            {targets.map((each) => (
              <option
                key={encode(each.kind, each.key)}
                value={encode(each.kind, each.key)}
              >
                {each.label}
                {each.kind === "dataset" ? " (dataset)" : ""}
              </option>
            ))}
          </select>
          {query.error && <Refused error={query.error} />}
          <p className="text-meta text-ink-muted">
            It goes to the business owner, else the owning team, else the
            admins.
          </p>
        </div>
      ) : (
        <p className="text-meta text-ink-secondary">
          About <strong className="text-ink">{target.label}</strong>. It goes to
          its business owner, else the owning team, else the admins.
        </p>
      )}
      <div className="flex flex-col gap-1">
        <label htmlFor={ids.title} className="text-meta text-ink-muted">
          Your question
        </label>
        <input
          id={ids.title}
          className="field w-full"
          value={title}
          maxLength={300}
          required
          placeholder="What do you want to know?"
          onChange={(event) => {
            setTitle(event.target.value);
          }}
        />
      </div>
      <div className="flex flex-col gap-1">
        <label htmlFor={ids.body} className="text-meta text-ink-muted">
          More detail (optional)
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
      </div>
      {chosen !== undefined && <AnsweredBefore target={chosen} />}
      <Refused error={ask.error} />
      <div className="flex items-center justify-between gap-3">
        <span className="text-meta text-ink-muted">
          You get a notification when someone answers.
        </span>
        <button
          type="submit"
          className="mb-button primary"
          disabled={ask.isPending || chosen === undefined}
        >
          Ask
        </button>
      </div>
    </form>
  );
}

/** The button that opens the ask form beside what it is about, or on /questions with a picker. */
export function AskButton({
  target,
  label,
  primary = false,
}: {
  target?: AskTarget;
  label: string;
  primary?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const Icon = target === undefined ? Plus : CircleHelp;
  return (
    <>
      <button
        ref={trigger}
        type="button"
        className={primary ? "mb-button primary" : "mb-button"}
        aria-haspopup="dialog"
        aria-expanded={open}
        data-ask-button
        onClick={() => {
          setOpen(!open);
        }}
      >
        <Icon size={14} aria-hidden="true" />
        {label}
      </button>
      <Popover
        anchor={trigger}
        open={open}
        title="Ask a question"
        onClose={() => {
          setOpen(false);
        }}
      >
        <AskForm
          target={target}
          onDone={() => {
            setOpen(false);
          }}
        />
      </Popover>
    </>
  );
}
