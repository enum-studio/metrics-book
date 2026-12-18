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
      "some models published after a full run that failed past its build",
      [some, run("chain", "failed", { transform: "passed" }), full],
      "waiting",
      "publish",
    ],
    [
      "some models published after a build of its own",
      [some, models, full],
      "waiting",
      null,
    ],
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

/*
 * The rule at the top of models-state.ts, played out: every model has the number
 * of the newest run that meant to build it and of the build the reports show. A
 * selection builds a model of its own, since nothing says that two overlap.
 */
describe("the state of the models in every order of up to four runs", () => {
  type Kind = { run: ModelRun; partial: boolean; shown: boolean };
  const P = "passed";
  const kinds: Kind[] = [false, true].flatMap((partial) =>
    (
      [
        // A run that ended before its build does not say that it was partial.
        [run("chain", "failed"), false],
        [run("chain", "failed", { transform: "failed" }, partial), false],
        [run("chain", "failed", { transform: P }, partial), false],
        [run("chain", "failed", { transform: P, publish: P }, partial), true],
        [run("chain", P, { transform: P, publish: P }, partial), true],
        [run("transform", P, { transform: P }, partial), false],
      ] as const
    ).map(([each, shown]) => ({ run: each, partial, shown })),
  );
  const rollback = { run: run("rollback", P), partial: false, shown: false };
  const hides = ({ run: { job, status }, shown }: Kind) =>
    !shown && (job === "rollback" || status === "failed");
  const orders = (length: number): Kind[][] =>
    length === 0
      ? [[]]
      : orders(length - 1).flatMap((order) =>
          [...kinds, rollback].map((kind) => [...order, kind]),
        );

  /** What the rule says of these runs, oldest first. */
  const expected = (order: Kind[]) => {
    const meant = new Map([["the rest", -1]]);
    const shows = new Map([["the rest", -1]]);
    order.forEach((kind, at) => {
      if (kind === rollback) {
        for (const model of meant.keys()) shows.set(model, -2);
        return;
      }
      if (kind.partial) meant.set(`selection ${String(at)}`, at);
      const built = kind.partial
        ? [`selection ${String(at)}`]
        : [...meant.keys()];
      for (const model of built) {
        meant.set(model, at);
        if (kind.shown) shows.set(model, at);
      }
    });
    if ([...meant].every(([model, at]) => shows.get(model) === at))
      return { state: "current", broke_at: null };
    const complete = order.findLastIndex((kind) => kind.shown && !kind.partial);
    const cause = order.slice(complete + 1).findLast(hides);
    const newest = order.at(-1);
    return {
      state:
        newest !== rollback && newest !== undefined && hides(newest)
          ? "failed"
          : "waiting",
      broke_at:
        cause === undefined || cause === rollback
          ? null
          : cause.run.stages.some((stage) => stage.status === P)
            ? "publish"
            : "transform",
    };
  };

  it.each([1, 2, 3, 4])("%i runs", (length) => {
    const wrong = orders(length).flatMap((order) => {
      const found = modelsState(order.map((kind) => kind.run).reverse());
      const rule = expected(order);
      return found?.state === rule.state && found.broke_at === rule.broke_at
        ? []
        : [{ order: order.map((kind) => kind.run), found, rule }];
    });
    expect(wrong.length, JSON.stringify(wrong[0])).toBe(0);
  });
});

it("says how far a failed run got", () => {
  expect(brokeAt(full)).toBeNull();
  expect(brokeAt(run("load", "failed"))).toBeNull();
  expect(
    brokeAt(run("chain", "failed", { transform: "passed", publish: "passed" })),
  ).toBe("finish");
});
