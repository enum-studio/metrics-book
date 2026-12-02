import type { EventLoopDelay } from "../src/ops/event-loop-delay.js";

/** A window that has not closed yet: the ops metrics export no delay. */
export const idleEventLoop: EventLoopDelay = {
  last: () => undefined,
  close: () => {},
};
