import { Check, Clock } from "lucide-react";
import type { ReactNode } from "react";
import type { operations } from "../../../api/schema";

type Send =
  operations["get_action_send"]["responses"][200]["content"]["application/json"];
/** Where the run of a handler is, by the steps its action's file names. */
export type Steps = Pick<Send, "steps" | "last_finished">;
/** Whether a send is under way, and when its handler looks again. */
export type Wait = Pick<Send, "status" | "wakes_at" | "waits">;
type NamedStep = NonNullable<Send["steps"]>[number];

export const MARKS = {
  waiting: ["bg-sunken text-ink-secondary", <Clock key="m" size={18} />],
  done: ["bg-accent-soft text-accent", <Check key="m" size={18} />],
  failed: ["bg-worse-soft text-worse", "!"],
  part: ["bg-warning-soft text-warning", "!"],
  unknown: ["bg-warning-soft text-warning", "?"],
} as const;

/** One line of a list of steps, with its mark. */
export function StepLine({
  mark,
  title,
  children,
}: {
  mark: keyof typeof MARKS;
  title: string;
  children: ReactNode;
}) {
  const [colours, icon] = MARKS[mark];
  return (
    <li className="flex gap-3 border-b border-border py-3">
      <span
        aria-hidden="true"
        className={`grid size-6 shrink-0 place-items-center rounded-full text-meta font-semibold ${colours}`}
      >
        {icon}
      </span>
      <span className="min-w-0 break-words">
        <span className="block font-semibold">{title}</span>
        <span className="block text-meta text-ink-secondary">{children}</span>
      </span>
    </li>
  );
}

const times = (count: number) =>
  count === 1 ? "once" : `${String(count)} times`;

export const underWay = ({ status }: Pick<Wait, "status">) =>
  ["pending", "sending", "waiting"].includes(status);

/**
 * When the handler of a send looks again, by the reader's own clock. A time that has
 * passed is no promise: the stack was down, or its turn is about to come.
 */
export function looksAgain(
  { status, wakes_at }: Wait,
  now = Date.now(),
): string | undefined {
  if (status !== "waiting" || wakes_at === undefined) return undefined;
  const at = new Date(wakes_at);
  if (at.getTime() <= now) return "Looks again in a moment";
  const time = new Intl.DateTimeFormat("en-GB", {
    hour: "2-digit",
    minute: "2-digit",
  }).format(at);
  return `Looks again at ${time}`;
}

/** What is known of one step, with how often a loop finished it. */
function standing({ state, finished }: NamedStep, waits: boolean) {
  if (state === "finished")
    return finished > 1 ? `Finished ${times(finished)}` : "Finished";
  const now =
    state === "stopped"
      ? "It stopped here"
      : waits
        ? "Not ready yet"
        : "Running now";
  return finished > 0 ? `${now}, finished ${times(finished)}` : now;
}

const STEP_MARKS = {
  finished: "done",
  running: "waiting",
  stopped: "part",
} as const;

/** The steps a run came to, in the words of its action's file. */
export function NamedSteps({
  steps = [],
  waits = false,
}: Pick<Steps, "steps"> & {
  /** The handler ended its run and looks again later. */
  waits?: boolean;
}) {
  return (
    steps.length > 0 && (
      <ol aria-label="Steps" className="border-t border-border">
        {steps.map((step) => (
          <StepLine
            key={step.name}
            mark={STEP_MARKS[step.state]}
            title={step.name}
          >
            {standing(step, waits)}
          </StepLine>
        ))}
      </ol>
    )
  );
}

/** Of a run that did not do all of it, the step that finished last. */
export const lastFinished = ({ last_finished }: Steps) =>
  last_finished == null
    ? []
    : [`The last step that finished: ${last_finished}`];

/** How a send stands in a chain of those that a person continued. */
export type Chain = Pick<Send, "continue_until" | "continues" | "continued_by">;

/** Whether the person may still go on with it. After that the api refuses it too. */
export const canContinue = ({ continue_until }: Chain, now = Date.now()) =>
  continue_until !== undefined && Date.parse(continue_until) > now;

/** Of a send that another one goes on from: what is missing is that one's to do. */
const NEXT = "the send that goes on from it";
export const CONTINUED = `You continued this. See ${NEXT}.`;

/** A line under a result's heading. Of one that was continued, `next` opens the send it names. */
export function SaidLine({
  text,
  next,
  className = "",
}: {
  text: string;
  next?: (() => void) | undefined;
  className?: string;
}) {
  const [before, after] = text.split(NEXT);
  return (
    <p className={`break-words text-ink-secondary ${className}`}>
      {text === CONTINUED && next !== undefined ? (
        <>
          {before}
          <button
            type="button"
            className="cursor-pointer text-left text-ink underline underline-offset-2"
            aria-haspopup="dialog"
            onClick={(event) => {
              if (event.detail <= 1) next();
            }}
          >
            {NEXT}
          </button>
          {after}
        </>
      ) : (
        text
      )}
    </p>
  );
}

export const doneAlready = (names: readonly string[]) =>
  `Done already: ${names.join(", ")}`;

const finishedOf = ({ steps = [] }: Steps) =>
  steps.filter(({ state }) => state === "finished").map(({ name }) => name);

type Effect = { effect?: Send["effect"] };
/**
 * Of one that can be continued, what is not done again, where anything is done. Nothing
 * where the finished steps are `drawn` below it.
 */
export function keptWords(send: Steps & Effect, drawn = false) {
  const finished = finishedOf(send);
  if (finished.length > 0) return drawn ? [] : [doneAlready(finished)];
  return send.effect === "part" ? ["What is done already stays done."] : [];
}

/** The one line for a list: the step it is on, or the last that finished. */
export function stepWords(send: Steps & Chain & Effect): string | undefined {
  if (canContinue(send)) return keptWords(send)[0];
  if (send.continued_by !== undefined) return CONTINUED;
  const running = send.steps?.find(({ state }) => state === "running");
  return running ? `Now: ${running.name}` : lastFinished(send)[0];
}
