import type { QueryClient } from "@tanstack/react-query";
import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { meQuery } from "../api/account";
import { api, ApiError } from "../api/client";
import type { operations } from "../api/schema";
import { actionSendQuery } from "../pages/blocks/table/action-send";
import { shellQuery } from "../pages/data";
import { close, openAt } from "../pages/test-open";
import { useDialogs } from "../shell/dialog-test";
import { sentListQuery } from "./page";

type Sent =
  operations["list_action_sends"]["responses"][200]["content"]["application/json"]["sends"][number];
const ASKED = {
  advice: null,
  reason: null,
  requested_at: "2026-11-25T09:12:00Z",
  started_at: null,
  finished_at: null,
};
const sent = (send_id: string, over: Partial<Sent> = {}): Sent => ({
  ...ASKED,
  send_id,
  action: "order_supplies",
  label: "Order supplies",
  on: { label: "Shelf A-14", visible: true },
  status: "done",
  effect: "all",
  opens: true,
  ...over,
});
const LOOK =
  "It may have gone through. Check the service before doing it again.";
const HIDDEN = "A row you can no longer see";
/** Who is signed in where a test opens a page. */
const ME = "person:viewer";

const seeded =
  (sends: Sent[], everyone = false, admin = everyone) =>
  (client: QueryClient) => {
    client.setQueryData(sentListQuery(everyone).queryKey, {
      pages: [{ sends, next_cursor: null }],
      pageParams: [undefined],
    });
    if (admin)
      client.setQueryData(
        meQuery.queryKey,
        (me) => me && { ...me, may_admin: true },
      );
  };
const cells = () =>
  [...document.querySelectorAll("main tr.data-row")].map((row) =>
    [...row.children].map((cell) => cell.textContent),
  );
const headings = () =>
  [...document.querySelectorAll("main tr.data-row")].map(
    (row) =>
      row.children[3]?.querySelector("span[aria-hidden] + div")?.firstChild
        ?.textContent,
  );
const tabs = () =>
  [...document.querySelectorAll('[aria-label="Whose sends"] a')].map((link) => [
    link.textContent,
    link.getAttribute("aria-current"),
  ]);

/** The list asks the api, which gives these answers in turn and then the last. */
const asking = (...answers: (Sent[] | Error)[]) => {
  const get = vi.spyOn(api, "GET");
  const answer = (each: Sent[] | Error | undefined) =>
    each instanceof Error
      ? Promise.reject(each)
      : Promise.resolve({
          data: { sends: each, next_cursor: null },
          response: new Response(),
        });
  for (const each of answers)
    get.mockImplementationOnce(() => answer(each) as never);
  get.mockImplementation(() => answer(answers.at(-1)) as never);
  return get;
};
const reads = (client: QueryClient) => {
  client.setQueryDefaults(["sent"], { enabled: true, retry: false });
};
const main = () => document.querySelector("main")?.textContent ?? "";
const settled = async () => {
  for (let turn = 0; turn < 5; turn += 1)
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
};
const press = (name: string) => {
  const button = [...document.querySelectorAll("main button")].find(
    (each) => each.textContent === name,
  );
  act(() => (button as HTMLButtonElement | undefined)?.click());
};

useDialogs();
afterEach(() => {
  close();
  vi.restoreAllMocks();
});

it("says what came of each send in the panel's words, with one line of why", async () => {
  await openAt(
    "/sent",
    seeded([
      sent("a"),
      sent("b", {
        status: "unknown",
        effect: "unknown",
        advice: LOOK,
        message: "Shelf A-14 did not answer.",
      }),
      sent("c", {
        status: "failed",
        effect: "none",
        advice: "The service refused it.",
        message: "Shelf A-14 is closed.",
      }),
      sent("d", { status: "sending", effect: null, on: null }),
    ]),
  );
  expect(cells().map((row) => row.slice(1))).toEqual([
    ["Order supplies", "Shelf A-14", "Done"],
    [
      "Order supplies",
      "Shelf A-14",
      `We cannot tell if it went through${LOOK}`,
    ],
    ["Order supplies", "Shelf A-14", "Nothing was doneShelf A-14 is closed."],
    ["Order supplies", "", "Sending"],
  ]);
  // Only an administrator has everyone's, and who sent each.
  expect(tabs()).toEqual([]);
  expect(document.querySelector("main thead")?.textContent).not.toContain(
    "Who",
  );
});

it("says of each send which step it is on, or the last that finished", async () => {
  await openAt(
    "/sent",
    seeded([
      sent("a", {
        status: "sending",
        effect: null,
        steps: [
          { name: "Create the product", state: "finished", finished: 1 },
          { name: "Add the pictures", state: "running", finished: 2 },
        ],
      }),
      sent("b", {
        status: "unknown",
        effect: "part",
        advice: LOOK,
        last_finished: "Create the product",
        steps: [
          { name: "Create the product", state: "finished", finished: 1 },
          { name: "Add the pictures", state: "stopped", finished: 0 },
        ],
      }),
      // Past on purpose, so no clock is in the words.
      sent("c", {
        status: "waiting",
        effect: null,
        waits: 1,
        wakes_at: "2026-01-01T00:00:00Z",
        steps: [{ name: "Wait for the label", state: "running", finished: 0 }],
      }),
    ]),
  );
  expect(cells().map((row) => row[3])).toEqual([
    "SendingNow: Add the pictures",
    `Only part of it was done${LOOK}The last step that finished: Create the product`,
    "RunningLooks again in a momentNow: Wait for the label",
  ]);
});

it("gives an administrator everyone's, with who sent each", async () => {
  await openAt(
    "/sent?show=everyone",
    seeded(
      [
        sent("a", { who: { kind: "person", name: "Kim Dahl" } }),
        sent("b", { who: { kind: "person", name: null } }),
      ],
      true,
    ),
  );
  expect(tabs()).toEqual([
    ["Mine", null],
    ["Everyone", "page"],
  ]);
  expect(cells().map((row) => row[3])).toEqual([
    "Kim Dahl",
    "Someone who is no longer here",
  ]);
});

it("says of a row whose action has changed only that it is no longer known", async () => {
  await openAt(
    "/sent",
    seeded([
      sent("a", {
        on: {
          label: "The action has changed since, so its row is not named",
          visible: false,
          unnamed: "changed",
        },
        opens: false,
      }),
      sent("b", {
        on: { label: HIDDEN, visible: false, unnamed: "hidden" },
        opens: false,
      }),
    ]),
  );
  expect(cells().map((row) => row[2])).toEqual(["No longer known", HIDDEN]);
});

it("says of a key that no row had only that, and asks nobody to check it", async () => {
  await openAt(
    "/sent",
    seeded([
      sent("a", {
        on: { label: "Order PO-1042", visible: true, not_in_data: true },
      }),
    ]),
  );
  expect(cells().map((row) => row[2])).toEqual([
    "Order PO-1042 Not in our data when this was sent",
  ]);
  expect(main()).not.toContain("check the number");
});

/** A person who may read everyone's, with these sends of their own and one of another's. */
const watching =
  (mine: Sent[], mayRead = true) =>
  (client: QueryClient) => {
    seeded(mine, false, true)(client);
    seeded(
      [sent("theirs", { who: { kind: "person", name: "Kim Dahl" } })],
      true,
    )(client);
    if (mayRead)
      client.setQueryData(
        shellQuery.queryKey,
        (shell) => shell && { ...shell, sends_everyone: true as const },
      );
  };

it.each([
  ["opens on everyone's with none of their own", "/sent", [], true, "Everyone"],
  [
    "stays on their own where they chose it",
    "/sent?show=mine",
    [],
    true,
    "Mine",
  ],
  [
    "stays on their own where they have some",
    "/sent",
    [sent("a")],
    true,
    "Mine",
  ],
  ["stays on their own without the right", "/sent", [], false, "Mine"],
])("%s", async (_, path, mine, mayRead, tab) => {
  await openAt(path, watching(mine, mayRead));
  await settled();
  expect(tabs().find(([, current]) => current === "page")?.[0]).toBe(tab);
});

it("lets whoever opens on everyone's choose their own", async () => {
  await openAt("/sent", watching([]));
  await settled();
  // What was read of their own went with the tab they left.
  act(() =>
    document
      .querySelector<HTMLElement>('[aria-label="Whose sends"] a')
      ?.click(),
  );
  await settled();
  expect(tabs()).toEqual([
    ["Mine", "page"],
    ["Everyone", null],
  ]);
});

it("opens a line in the result panel, and none that the api would not answer", async () => {
  await openAt("/sent", (client) => {
    seeded([
      sent("a"),
      sent("b", { on: { label: HIDDEN, visible: false }, opens: false }),
    ])(client);
    client.setQueryData(actionSendQuery("a", ME).queryKey, {
      ...ASKED,
      send_id: "a",
      status: "done",
      effect: "part",
      advice: "Part of it was done.",
    });
  });
  const lines = [...document.querySelectorAll("main tr.data-row")];
  expect(lines[1]?.textContent).toContain(HIDDEN);
  expect(lines[1]?.querySelector("button")).toBeNull();
  const line = lines[0]?.querySelector("button");
  expect(line?.textContent).toMatch(/, Order supplies$/u);
  act(() => line?.click());
  const panel = document.querySelector("dialog[open]");
  // What the panel says is what the status answers, not what the line said.
  expect(panel?.querySelector("h3")?.textContent).toBe(
    "Only part of it was done",
  );
  expect(panel?.querySelector("h2")?.textContent).toBe(
    "Order supplies · Shelf A-14",
  );
});

it.each([
  [
    "the answer, with whose service a link opens",
    {
      answer: "shown",
      result: { product: "https://shop.example.com/p/1" },
      result_shape: [{ name: "product", type: "url" }],
    },
    "Open on shop.example.com",
  ],
  [
    "that a day has passed",
    { answer: "expired", does: "read" },
    "The answer is kept for 24 hours.",
  ],
  [
    "that there was one, to an administrator",
    { answer: "theirs", does: "read" },
    "Only the person who asked can read it.",
  ],
  [
    "that a day has passed since a create",
    { answer: "expired", does: "create" },
    "What came back is kept for 24 hours.",
  ],
  [
    "that a create gave something, to an administrator",
    { answer: "theirs", does: "create" },
    "Only the person who sent it can see what came back.",
  ],
  [
    "that it cannot be shown now",
    { answer: "withheld" },
    "The answer cannot be shown to you now.",
  ],
] as const)("says %s, and what happened", async (_, told, line) => {
  await openAt("/sent", (client) => {
    seeded([sent("a")])(client);
    client.setQueryData(actionSendQuery("a", ME).queryKey, {
      ...ASKED,
      send_id: "a",
      status: "done",
      effect: "all",
      ...told,
    } as never);
  });
  act(() =>
    document.querySelector<HTMLElement>("main tr.data-row button")?.click(),
  );
  const panel = document.querySelector("dialog[open]");
  expect(panel?.querySelector("h3")?.textContent).toBe("Done");
  expect(panel?.textContent).toContain(line);
  const terms = [...(panel?.querySelectorAll("dt") ?? [])];
  expect(terms.at(-1)?.textContent).toBe("When");
  // The list itself never holds it.
  expect(document.querySelector("main table")?.textContent).not.toContain(
    "shop.example.com",
  );
});

it("heads what was done with the action's own line, in the list and in the panel", async () => {
  await openAt(
    "/sent",
    seeded([
      sent("a", { when_done: { title: "Supplies ordered", confirmed: true } }),
      sent("b", {
        effect: "part",
        status: "failed",
        when_done: { title: "Supplies ordered", confirmed: true },
      }),
    ]),
  );
  // The headings alone: a line that was not all done says why beside it.
  expect(headings()).toEqual(["Supplies ordered", "Only part of it was done"]);
  act(() =>
    document.querySelector<HTMLElement>("main tr.data-row button")?.click(),
  );
  const panel = document.querySelector("dialog[open]");
  expect(panel?.querySelector("h3")?.textContent).toBe("Supplies ordered");
  expect(panel?.textContent).toContain("The service has confirmed it.");
});

it("asks again each time it opens, so a send just made is in it", async () => {
  const get = asking([sent("a")]);
  // Nothing is seeded: the query is the page's own, made with its own options.
  const { client, router } = await openAt("/sent", reads);
  await settled();
  expect(cells()).toHaveLength(1);
  await act(() => router.navigate({ to: "/inbox" }));
  expect(cells()).toHaveLength(0);
  // What the visit read is dropped, so the next one shows no old lines.
  await settled();
  expect(client.getQueryData(sentListQuery(false).queryKey)).toBeUndefined();
  get.mockImplementation(
    () =>
      Promise.resolve({
        data: { sends: [sent("b"), sent("a")], next_cursor: null },
        response: new Response(),
      }) as never,
  );
  await act(() => router.navigate({ to: "/sent" }));
  await settled();
  expect(cells()).toHaveLength(2);
  client.clear();
});

it("never says that nothing was sent before the api has answered", async () => {
  vi.spyOn(api, "GET").mockReturnValue(new Promise(() => undefined) as never);
  await openAt("/sent", (client) => {
    seeded([])(client);
    reads(client);
  });
  expect(document.querySelector("[data-empty-state]")).toBeNull();
});

it("keeps the lines it has when the list cannot be read again, and says why", async () => {
  asking(new ApiError(503, "unavailable", "The api is busy."), [
    sent("b"),
    sent("a"),
  ]);
  await openAt("/sent", (client) => {
    seeded([sent("a")])(client);
    reads(client);
  });
  await settled();
  expect(main()).toContain("The api is busy.");
  expect(cells()).toHaveLength(1);
  press("Try again");
  await settled();
  expect(cells()).toHaveLength(2);
  expect(main()).not.toContain("The api is busy.");
});

it("keeps the lines it has when older ones cannot be read", async () => {
  await openAt("/sent", (client) => {
    client.setQueryData(sentListQuery(false).queryKey, {
      pages: [{ sends: [sent("b")], next_cursor: "older" }],
      pageParams: [undefined],
    });
    client.setQueryDefaults(["sent"], { retry: false });
  });
  asking(new ApiError(503, "unavailable", "The api is busy."), [sent("a")]);
  press("Show more");
  await settled();
  expect(main()).toContain("The api is busy.");
  expect(cells()).toHaveLength(1);
  press("Try again");
  await settled();
  expect(cells()).toHaveLength(2);
});

it("names no period where nothing was sent, since sends are never deleted", async () => {
  await openAt("/sent", seeded([]));
  expect(document.querySelector("[data-empty-state] h2")?.textContent).toBe(
    "You have not sent anything",
  );
});

it("asks again while a send waits, seldom, and not for several pages", () => {
  const every = sentListQuery(false).refetchInterval as unknown as (query: {
    state: { data: unknown; error: Error | null };
  }) => number | false;
  const page = (status: Sent["status"]) => ({
    sends: [sent("a", { status })],
    next_cursor: null,
  });
  const after = (error: Error | null, ...pages: ReturnType<typeof page>[]) =>
    every({ state: { data: { pages }, error } });
  expect(after(null, page("sending"))).toBe(15_000);
  expect(after(null, page("pending"))).toBe(15_000);
  expect(after(null, page("waiting"))).toBe(15_000);
  expect(after(null, page("done"))).toBe(false);
  // Asking again would read each page, and each takes a query of the allowance.
  expect(after(null, page("sending"), page("done"))).toBe(false);
  expect(every({ state: { data: undefined, error: null } })).toBe(false);
  // One failure does not end it, and a refusal does.
  expect(
    after(new ApiError(503, "unavailable", "Busy."), page("sending")),
  ).toBe(60_000);
  expect(
    after(new ApiError(429, "rate_limited", "Wait."), page("sending")),
  ).toBe(60_000);
  expect(after(new ApiError(403, "forbidden", "No."), page("sending"))).toBe(
    false,
  );
});

it("names the row first and its key beside it, and says where the name is hidden", async () => {
  await openAt(
    "/sent",
    seeded([
      sent("a", {
        on: {
          label: "Order 7",
          visible: true,
          name: "Purchase order 7",
          key: "7",
        },
      }),
      sent("b", { on: { label: "Order 8", visible: true, name_hidden: true } }),
      sent("c", { on: { label: "Order 9", visible: true } }),
    ]),
  );
  expect(cells().map((row) => row[2])).toEqual([
    "Purchase order 7 (7)",
    "Order 8 name hidden from you",
    "Order 9",
  ]);
});

it("has Continue on the line of a send that stopped where it can go on, and on no other", async () => {
  const stopped: Partial<Sent> = {
    status: "unknown",
    effect: "part",
    message: "The pictures were refused",
    steps: [{ name: "Create the product", state: "finished", finished: 1 }],
  };
  const until = new Date(Date.now() + 60_000).toISOString();
  await openAt("/sent", (client) => {
    seeded([
      sent("a", { ...stopped, continue_until: until }),
      sent("b", { ...stopped, continue_until: new Date(0).toISOString() }),
      sent("c", { ...stopped, continued_by: "a" }),
      sent("d"),
    ])(client);
    client.setQueryDefaults(["pages", "continue"], { enabled: true });
  });
  const lines = [...document.querySelectorAll("main tr.data-row")];
  expect(
    lines.map((row) => row.querySelectorAll("button[aria-haspopup]").length),
    // The line, and what it offers or names.
  ).toEqual([2, 1, 2, 1]);
  expect(lines[0]?.textContent).toContain("Done already: Create the product");
  expect(lines[2]?.textContent).toContain("You continued this.");
  const post = vi
    .spyOn(api, "POST")
    .mockReturnValue(new Promise(() => undefined));
  press("Continue: Order supplies");
  await settled();
  // It asks what goes first. Nothing is sent by the press itself.
  expect(post.mock.calls).toEqual([
    [
      "/api/v1/actions/sends/{id}/continue",
      expect.objectContaining({
        params: { path: { id: "a" }, query: { dry_run: true } },
      }),
    ],
  ]);
  const [dialog] = [...document.querySelectorAll("dialog[open]")];
  expect(dialog?.getAttribute("aria-label")).toBe("Continue Order supplies");
});

it("opens the send that goes on from one, from its line and from its panel", async () => {
  const stopped: Partial<Sent> = { status: "unknown", effect: "part" };
  const sends = [
    sent("b", { label: "The next", continues: "a" }),
    sent("a", { ...stopped, label: "The first", continued_by: "b" }),
  ];
  await openAt("/sent", seeded(sends));
  const panel = () =>
    document.querySelector("dialog[open]")?.getAttribute("aria-label");
  const follow = (where: string) => {
    act(() => {
      document
        .querySelector<HTMLButtonElement>(`${where} button.underline`)
        ?.click();
    });
  };
  follow("main tr.data-row");
  expect(panel()).toBe("The next");
  close();
  await openAt("/sent", seeded(sends));
  act(() => {
    document
      .querySelectorAll<HTMLButtonElement>("main tr.data-row .row-link")[1]
      ?.click();
  });
  expect(panel()).toBe("The first");
  follow("dialog[open]");
  expect(panel()).toBe("The next");
});
