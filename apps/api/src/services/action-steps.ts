import { z } from "zod";

/** What a send that has not ended reads. */
export const UNDER_WAY: readonly string[] = ["pending", "sending", "waiting"];

/** The columns of `action_send` with what a send keeps of the steps its action's file named as it was queued. */
export type KeptSteps = {
  /** Their words, or null where the file named none. */
  step_names: string[] | null;
  /** How often the handler named each. */
  step_counts: number[] | null;
  /**
   * The one it named last, by its place from 1, and the one it named before. Before the
   * first of a send that continues another, the last that finished in that one.
   */
  step_now: number | null;
  step_before: number | null;
};

/**
 * Where a handler's run is or was, by the steps its action's file names. The words
 * are the file's, kept with the send as it was queued. A handler gives numbers alone.
 */
export const sendSteps = {
  /** Each step the run came to, once, in the file's order. Absent where the file names none. */
  steps: z
    .array(
      z.object({
        name: z.string(),
        /** `stopped`: the run ended in it, and nothing says that it finished. */
        state: z.enum(["finished", "running", "stopped"]),
        /** How many times it finished, which a loop makes more than one. */
        finished: z.number().int().min(0),
      }),
    )
    .optional(),
  /**
   * The step that finished last, for a run that ended without doing all of it. Null
   * where none did, and absent for any other send.
   */
  last_finished: z.string().nullable().optional(),
};

/**
 * A step is finished once the next is named, or once the run ended `done`. What the
 * send did at the service is for its `effect` to say, never for these.
 */
export function toldSteps(
  { step_names, step_counts, step_now, step_before }: KeptSteps,
  { status, effect }: { status: string; effect: string | null },
): z.infer<z.ZodObject<typeof sendSteps>> {
  if (step_names === null || step_counts === null) return {};
  const running = UNDER_WAY.includes(status);
  // One that goes on from another send is on no step until its handler names one.
  const last = status === "done" ? (step_now ?? step_before) : step_before;
  return {
    steps: step_names.flatMap((name, index) => {
      const named = step_counts[index] ?? 0;
      if (named === 0) return [];
      const open = status !== "done" && index + 1 === step_now;
      return [
        {
          name,
          state: open ? (running ? "running" : "stopped") : "finished",
          finished: open ? named - 1 : named,
        } as const,
      ];
    }),
    ...(!running &&
      !(status === "done" && effect === "all") && {
        last_finished: last === null ? null : (step_names[last - 1] ?? null),
      }),
  };
}
