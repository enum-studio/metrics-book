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

/** The one line for a list: the step it is on, or the last that finished. */
export function stepWords(send: Steps): string | undefined {
  const running = send.steps?.find(({ state }) => state === "running");
  return running ? `Now: ${running.name}` : lastFinished(send)[0];
}
