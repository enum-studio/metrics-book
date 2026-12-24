import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { ActionSendStatus, actionSendQuery } from "./action-send";
import { stepWords } from "./action-steps";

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
