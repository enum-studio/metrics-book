import { expect, it } from "vitest";
import { toldSteps } from "./action-steps.js";

const kept = (counts: number[], now: number | null, before: number | null) => ({
  step_names: ["Create the product", "Add the pictures", "Publish"],
  step_counts: counts,
  step_now: now,
  step_before: before,
});

it("shows a step that a loop names many times once, with how often it finished", () => {
  const loop = kept([1, 5, 0], 2, 2);
  const [first, second] = ["Create the product", "Add the pictures"];
  expect(toldSteps(loop, { status: "sending", effect: null })).toEqual({
    steps: [
      { name: first, state: "finished", finished: 1 },
      { name: second, state: "running", finished: 4 },
    ],
  });
  expect(toldSteps(loop, { status: "unknown", effect: "part" })).toEqual({
    steps: [
      { name: first, state: "finished", finished: 1 },
      { name: second, state: "stopped", finished: 4 },
    ],
    last_finished: second,
  });
  expect(toldSteps(loop, { status: "done", effect: "all" }).steps?.[1]).toEqual(
    { name: second, state: "finished", finished: 5 },
  );
});

it("says that no step finished of a run that came to none", () => {
  const none = kept([0, 0, 0], null, null);
  expect(toldSteps(none, { status: "pending", effect: null })).toEqual({
    steps: [],
  });
  expect(toldSteps(none, { status: "failed", effect: "none" })).toEqual({
    steps: [],
    last_finished: null,
  });
});

it("says nothing of a send whose file named no step", () => {
  const bare = {
    step_names: null,
    step_counts: null,
    step_now: null,
    step_before: null,
  };
  expect(toldSteps(bare, { status: "failed", effect: "none" })).toEqual({});
});
