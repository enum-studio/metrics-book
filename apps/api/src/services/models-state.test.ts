import { describe, expect, it } from "vitest";
import { brokeAt, modelsState, type ModelRun } from "./models-state.js";

const run = (
  job: string,
  status: string,
  stages: Partial<Record<"transform" | "publish", string>> = {},
  partial = false,
): ModelRun => ({
  run_id: `${job}-${status}`,
  job,
  status,
  started_at: "2026-12-18T02:00:00Z",
  partial,
  stages: (["transform", "publish"] as const).flatMap((stage) => {
    const outcome = stages[stage];
    return outcome
      ? [{ stage, status: outcome, started_at: "", duration_ms: 1 }]
      : [];
  }),
});
const full = run("chain", "passed", { transform: "passed", publish: "passed" });
const broken = run("chain", "failed", { transform: "failed" });

describe("the state of the models, from the newest run", () => {
  const some = run(
    "chain",
    "passed",
    { transform: "passed", publish: "passed" },
    true,
  );
  const models = run("transform", "passed", { transform: "passed" });
  it.each<[string, ModelRun[], string | undefined, string | null | undefined]>([
    ["nothing has run", [], undefined, undefined],
    ["a full run", [full, broken], "current", null],
    ["a failed build", [broken, full], "failed", "transform"],
    [
      "a run killed while it built",
      [run("chain", "failed"), full],
      "failed",
      "transform",
    ],
    [
      "a publish that failed or was killed",
      [run("chain", "failed", { transform: "passed" }), full],
      "failed",
      "publish",
    ],
    [
      "a run that failed after it published",
      [
        run("chain", "failed", { transform: "passed", publish: "passed" }),
        broken,
      ],
      "current",
      null,
    ],
    [
      "a failed run behind one still going",
      [run("chain", "running"), broken],
      "failed",
      "transform",
    ],
    [
      "a run skipped in the queue",
      [run("chain", "skipped"), full],
      "current",
      null,
    ],
    ["a full rebuild not published", [models, broken], "waiting", "transform"],
    [
      "some models rebuilt and published",
      [some, broken],
      "waiting",
      "transform",
    ],
    [
      "a rebuild published by its own run",
      [run("publish", "passed", { publish: "passed" }), models, broken],
      "current",
      null,
    ],
    // A publish with no build of its own refuses, and changes nothing.
    ["a refused publish", [run("publish", "failed"), full], "current", null],
    ["a build of its own after a full run", [models, full], "waiting", null],
    ["some models published after a full run", [some, full], "current", null],
    ["a first build not published", [models], "waiting", null],
    ["a rollback", [run("rollback", "passed"), full], "waiting", null],
    [
      "a full run after a rollback",
      [full, run("rollback", "passed")],
      "current",
      null,
    ],
    [
      "a rebuild that failed as well",
      [run("transform", "failed", { transform: "failed" }), broken],
      "failed",
      "transform",
    ],
  ])("%s", (_, runs, state, broke) => {
    const found = modelsState(runs);
    expect(found?.state).toBe(state);
    expect(found?.broke_at).toBe(broke);
  });
});

it("says how far a failed run got", () => {
  expect(brokeAt(full)).toBeNull();
  expect(brokeAt(run("load", "failed"))).toBeNull();
  expect(
    brokeAt(run("chain", "failed", { transform: "passed", publish: "passed" })),
  ).toBe("finish");
});
