import { setTimeout as pause } from "node:timers/promises";

/**
 * What the steps of a start may take together before a missed one ends it. Well
 * under the two minutes that the api's health check gives a start.
 */
export const START_PATIENCE_MS = 20_000;
const ASK_AGAIN_MS = 500;

/**
 * The server stopped a statement at its deadline, is starting or is going away, or
 * the connection is lost. Not all of class 08: a pooler refuses a login with 08P01.
 */
const LATE_STATES = new Set([
  "57014",
  "57P01",
  "57P02",
  "57P03",
  "08000",
  "08001",
  "08003",
  "08006",
]);
const LATE_SOCKETS = new Set([
  "EAI_AGAIN",
  "ECONNREFUSED",
  "ECONNRESET",
  "EPIPE",
  "ETIMEDOUT",
]);
/** pg gives its own deadlines and lost connections no code, only these words. */
const LATE_WORDS = new Set([
  "Client has encountered a connection error and is not queryable",
  "Connection terminated due to connection timeout",
  "Connection terminated unexpectedly",
  "Query read timeout",
  "timeout exceeded when trying to connect",
  "timeout expired",
]);

/**
 * Whether the database missed a deadline or the connection was lost, so the same
 * question may get an answer a moment later. Everything else, such as a wrong
 * password or a missing right, is an answer. Better Auth and Drizzle wrap the
 * error, so it is looked for along the cause chain.
 */
export function isLate(error: unknown): boolean {
  let current = error;
  for (let depth = 0; depth < 10 && current instanceof Error; depth += 1) {
    const code = "code" in current ? current.code : undefined;
    if (
      typeof code === "string" &&
      (LATE_STATES.has(code) || LATE_SOCKETS.has(code))
    )
      return true;
    if (LATE_WORDS.has(current.message)) return true;
    current = current.cause;
  }
  return false;
}

export type StartPatience = {
  /** Runs a step that waits by itself, for at most what is left of the shared time. */
  within: <T>(run: (leftMs: number) => Promise<T>) => Promise<T>;
  /**
   * Runs one step, and again while its error is a late one and time is left. So a
   * step here must do no harm when it runs twice.
   */
  step: <T>(name: string, run: () => Promise<T>) => Promise<T>;
};

/**
 * One wait for all the steps of a start, so that a slow database holds up a start
 * and does not end it. An attempt that is under way when the time ends is let
 * finish, at its own deadline. `waiting` is called before each new attempt.
 */
export function createStartPatience(
  waiting: (step: string, error: unknown) => void,
  patienceMs = START_PATIENCE_MS,
): StartPatience {
  let spent = 0;
  return {
    async within(run) {
      const began = performance.now();
      try {
        return await run(Math.max(0, patienceMs - spent));
      } finally {
        spent += performance.now() - began;
      }
    },
    async step(name, run) {
      for (;;) {
        const began = performance.now();
        try {
          return await run();
        } catch (error) {
          if (
            !isLate(error) ||
            spent + performance.now() - began + ASK_AGAIN_MS >= patienceMs
          )
            throw error;
          waiting(name, error);
          await pause(ASK_AGAIN_MS);
        } finally {
          spent += performance.now() - began;
        }
      }
    },
  };
}
