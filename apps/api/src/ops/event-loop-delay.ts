import { monitorEventLoopDelay } from "node:perf_hooks";

/** The part of Node's IntervalHistogram the window reads, in nanoseconds. */
export type DelayHistogram = {
  enable(): boolean;
  disable(): boolean;
  percentile(percentile: number): number;
  readonly max: number;
  reset(): void;
};

export type DelayMinute = {
  p99Ms: number;
  maxMs: number;
  /** When the window closed, in Unix seconds, so a reader can place it. */
  endSeconds: number;
};

export type EventLoopDelay = {
  /** The last whole window, so scrapes at any rate read the same minute. */
  last(): DelayMinute | undefined;
  close(): void;
};

const RESOLUTION_MS = 10;

/**
 * How late the API's own timers ran, per fixed window. Node records the whole
 * gap between its sampling ticks, so the tick interval is taken off: an idle
 * process reads about 0, not 10 ms.
 */
export function createEventLoopDelayWindow({
  histogram = monitorEventLoopDelay({ resolution: RESOLUTION_MS }),
  resolutionMs = RESOLUTION_MS,
  windowMs = 60_000,
  now = Date.now,
}: {
  histogram?: DelayHistogram;
  resolutionMs?: number;
  windowMs?: number;
  now?: () => number;
} = {}): EventLoopDelay {
  let last: DelayMinute | undefined;
  const late = (nanoseconds: number) =>
    Math.max(0, nanoseconds / 1e6 - resolutionMs);
  histogram.enable();
  const timer = setInterval(() => {
    last = {
      p99Ms: late(histogram.percentile(99)),
      maxMs: late(histogram.max),
      endSeconds: now() / 1000,
    };
    histogram.reset();
  }, windowMs);
  timer.unref();
  return {
    last: () => last,
    close() {
      clearInterval(timer);
      histogram.disable();
    },
  };
}
