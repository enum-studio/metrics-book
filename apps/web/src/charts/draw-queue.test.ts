import { afterEach, beforeEach, expect, it, vi } from "vitest";

type Queue = typeof import("./draw-queue");

// A fake observer: the test says where each chart is, as the browser would.
let report: (element: Element, near: boolean) => void = () => undefined;
let idleWork: (() => void)[] = [];

class FakeObserver {
  constructor(private readonly callback: IntersectionObserverCallback) {
    report = (element, near) => {
      this.callback(
        [
          {
            target: element,
            isIntersecting: near,
          } as IntersectionObserverEntry,
        ],
        this as unknown as IntersectionObserver,
      );
    };
  }
  observe() {
    return undefined;
  }
  unobserve() {
    return undefined;
  }
}

async function freshQueue(): Promise<Queue> {
  vi.resetModules();
  return import("./draw-queue");
}

/** One frame and the task after it: where the queue draws its next chart. */
const nextDraw = () => vi.advanceTimersByTimeAsync(20);

beforeEach(() => {
  vi.useFakeTimers({
    toFake: ["setTimeout", "clearTimeout", "requestAnimationFrame"],
  });
  idleWork = [];
  vi.stubGlobal("IntersectionObserver", FakeObserver);
  vi.stubGlobal("requestIdleCallback", (work: () => void) => {
    idleWork.push(work);
    return idleWork.length;
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const runIdle = () => {
  const work = idleWork;
  idleWork = [];
  for (const each of work) each();
};

it("draws the charts in view after the paint, before any out of view", async () => {
  const { drawWhenSeen } = await freshQueue();
  const drawn: string[] = [];
  const [low, top, second] = ["low", "top", "second"].map(() =>
    document.createElement("div"),
  ) as [HTMLDivElement, HTMLDivElement, HTMLDivElement];
  drawWhenSeen(low, () => drawn.push("low"));
  drawWhenSeen(top, () => drawn.push("top"));
  drawWhenSeen(second, () => drawn.push("second"));
  report(low, false);
  report(top, true);
  report(second, true);
  expect(drawn).toEqual([]);
  await nextDraw();
  expect(drawn).toEqual(["top", "second"]);
  runIdle();
  expect(drawn).toEqual(["top", "second", "low"]);
});

it("leaves what does not fit in one slice to the next task", async () => {
  const { drawWhenSeen } = await freshQueue();
  let now = 0;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  const drawn: string[] = [];
  const [slow, next] = [0, 1].map(() => document.createElement("div")) as [
    HTMLDivElement,
    HTMLDivElement,
  ];
  drawWhenSeen(slow, () => {
    drawn.push("slow");
    now += 45;
  });
  drawWhenSeen(next, () => drawn.push("next"));
  report(slow, true);
  report(next, true);
  await vi.advanceTimersByTimeAsync(17);
  expect(drawn).toEqual(["slow"]);
  await vi.advanceTimersByTimeAsync(1);
  expect(drawn).toEqual(["slow", "next"]);
});

it("waits for every chart's place before drawing out of view in idle time", async () => {
  const { drawWhenSeen } = await freshQueue();
  const drawn: string[] = [];
  const far = document.createElement("div");
  const unknown = document.createElement("div");
  drawWhenSeen(far, () => drawn.push("far"));
  drawWhenSeen(unknown, () => drawn.push("unknown"));
  report(far, false);
  await nextDraw();
  expect(idleWork).toHaveLength(0);
  report(unknown, true);
  await nextDraw();
  expect(drawn).toEqual(["unknown"]);
  await nextDraw();
  runIdle();
  expect(drawn).toEqual(["unknown", "far"]);
});

it("draws a chart that scrolls near before the idle queue reaches it", async () => {
  const { drawWhenSeen } = await freshQueue();
  const drawn: string[] = [];
  const first = document.createElement("div");
  const second = document.createElement("div");
  drawWhenSeen(first, () => drawn.push("first"));
  drawWhenSeen(second, () => drawn.push("second"));
  report(first, false);
  report(second, false);
  await nextDraw();
  report(second, true);
  await nextDraw();
  expect(drawn).toEqual(["second"]);
});

it("never draws a chart whose screen has gone", async () => {
  const { drawWhenSeen } = await freshQueue();
  const draw = vi.fn();
  const element = document.createElement("div");
  const cancel = drawWhenSeen(element, draw);
  report(element, true);
  cancel();
  await nextDraw();
  runIdle();
  expect(draw).not.toHaveBeenCalled();
});

it("draws at once where nothing reports what is in view", async () => {
  vi.stubGlobal("IntersectionObserver", undefined);
  const { drawWhenSeen } = await freshQueue();
  const draw = vi.fn();
  drawWhenSeen(document.createElement("div"), draw);
  expect(draw).toHaveBeenCalledTimes(1);
});
