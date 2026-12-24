import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import { ActionSendStatus, actionSendQuery } from "./action-send";
import { looksAgain, stepWords } from "./action-steps";

const MADE = { name: "Create the product", state: "finished", finished: 1 };
const PICTURES = { name: "Add the pictures" };

function shown(send: object) {
  const client = new QueryClient();
  client.setQueryData(actionSendQuery("send").queryKey, {
    send_id: "send",
    reason: null,
    advice: null,
    effect: null,
    requested_at: "2026-12-24T09:12:00Z",
    started_at: null,
    finished_at: null,
    ...send,
  } as never);
  const markup = renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <ActionSendStatus sendId="send" />
    </QueryClientProvider>,
  );
  client.clear();
  return markup;
}
/** Each line of the list with this name, as its title and what is said of it. */
const lines = (markup: string, label = "Steps") => {
  const list = new RegExp(`<ol aria-label="${label}".*?</ol>`, "u").exec(
    markup,
  )?.[0];
  return [
    ...(list ?? "").matchAll(
      /block font-semibold">([^<]*)<\/span><span[^>]*>([^<]*)</gu,
    ),
  ].map(([, title, said]) => [title, said]);
};
const call = (status: number | null) => ({
  operation: "shop.add_picture",
  service: "Example Shop",
  status,
  ms: 3,
  write: true,
  started: true,
});
const run = (...calls: object[]) => ({
  status: "unknown",
  cause: null,
  message: null,
  error: null,
  calls,
});

it("shows what is finished and what is running, and no count of all steps", () => {
  const markup = shown({
    status: "sending",
    steps: [MADE, { ...PICTURES, state: "running", finished: 2 }],
  });
  expect(lines(markup)).toEqual([
    ["Create the product", "Finished"],
    ["Add the pictures", "Running now, finished 2 times"],
  ]);
  expect(markup).not.toMatch(/\d of \d|last step/u);
});

afterEach(() => {
  vi.useRealTimers();
});

it("says of one that waits what it waits for, when it looks again and that it can be closed", () => {
  vi.useFakeTimers({ now: new Date(2026, 11, 24, 14, 12) });
  const waiting = {
    status: "waiting",
    waits: 2,
    wakes_at: new Date(2026, 11, 24, 14, 20).toISOString(),
    steps: [MADE, { ...PICTURES, state: "running", finished: 0 }],
  } as const;
  const markup = shown(waiting);
  expect(markup).toContain(">Running</h3>");
  expect(markup).toMatch(
    /Looks again at 14:20<\/p><p[^>]*>You can close this, it carries on\./u,
  );
  expect(lines(markup)).toEqual([
    ["Create the product", "Finished"],
    ["Add the pictures", "Not ready yet"],
  ]);
  // A time that has passed is no promise, and a run under way names none.
  vi.setSystemTime(new Date(2026, 11, 24, 14, 21));
  expect(looksAgain(waiting)).toBe("Looks again in a moment");
  const woken = shown({ ...waiting, status: "sending", wakes_at: undefined });
  expect(woken).toContain(">Running</h3>");
  expect(woken).not.toContain("Looks again");
  expect(lines(woken)[1]).toEqual(["Add the pictures", "Running now"]);
});

it("shows a loop's step once, and no call beside the steps where all was done", () => {
  const markup = shown({
    status: "done",
    effect: "all",
    steps: [MADE, { ...PICTURES, state: "finished", finished: 3 }],
    run: { ...run(call(201), call(201), call(201)), status: "done" },
  });
  expect(lines(markup)).toEqual([
    ["Create the product", "Finished"],
    ["Add the pictures", "Finished 3 times"],
  ]);
  expect(markup).not.toContain("Example Shop");
});

it.each([
  ["part", "Only part of it was done"],
  ["unknown", "We cannot tell if it went through"],
  ["none", "Nothing was done"],
])(
  "says the last step that finished under the api's own words: %s",
  (effect, title) => {
    const markup = shown({
      status: effect === "none" ? "failed" : "unknown",
      effect,
      advice: "Look at Example Shop.",
      steps: [MADE, { ...PICTURES, state: "stopped", finished: 0 }],
      last_finished: "Create the product",
      run: run(call(201), call(null)),
    });
    expect(markup).toContain(`>${title}</h3>`);
    expect(markup).toContain("The last step that finished: Create the product");
    expect(lines(markup)[1]).toEqual(["Add the pictures", "It stopped here"]);
    expect(lines(markup, "Calls to check")).toHaveLength(2);
  },
);

it.each(["part", "unknown"])(
  "keeps the write that went through beside the steps: %s",
  (effect) => {
    const markup = shown({
      status: "unknown",
      effect,
      steps: [MADE, { ...PICTURES, state: "stopped", finished: 0 }],
      run: run(call(201), call(null)),
    });
    expect(markup.match(/Done in <\/span>Example Shop/gu)).toHaveLength(1);
    expect(markup).toContain("Example Shop: not known whether it went through");
  },
);

it("gives a list one line: the step it is on, or the last that finished", () => {
  const steps = [MADE, { ...PICTURES, state: "running", finished: 0 }] as never;
  expect(stepWords({ steps })).toBe("Now: Add the pictures");
  expect(stepWords({ steps: [], last_finished: "Publish" })).toBe(
    "The last step that finished: Publish",
  );
  expect(stepWords({ steps: [], last_finished: null })).toBeUndefined();
  expect(stepWords({})).toBeUndefined();
});

it("says of one that can be continued what is done, and not to do the rest by hand", () => {
  const stopped = {
    status: "unknown",
    effect: "part",
    advice: "Check what is missing before you do the rest.",
    steps: [MADE, { ...PICTURES, state: "stopped", finished: 0 }],
    last_finished: "Create the product",
    run: { ...run(call(201), call(422)), message: "The pictures were refused" },
  };
  const until = new Date(Date.now() + 60_000).toISOString();
  const open = { ...stopped, continue_until: until };
  const markup = shown(open);
  expect(markup).toContain("The pictures were refused");
  // The steps are drawn below, so no sentence says it of them again.
  expect(markup).not.toContain("Done already");
  expect(lines(markup)[0]).toEqual(["Create the product", "Finished"]);
  expect(markup).not.toContain("Check what is missing");
  // Where the file names none, only a sentence can say it.
  expect(shown({ ...open, steps: [], last_finished: null })).toContain(
    "What is done already stays done.",
  );
  expect(stepWords(open as never)).toBe("Done already: Create the product");
  // Once its time is over, or another send goes on from it, it says so.
  const over = { ...stopped, continue_until: new Date(0).toISOString() };
  expect(shown(over)).toContain("Check what is missing");
  const next = { ...stopped, continued_by: "s2" };
  expect(shown(next)).toContain("You continued this.");
  expect(shown(next)).not.toContain("Check what is missing");
  expect(stepWords(next as never)).toMatch(/^You continued this\./u);
});
