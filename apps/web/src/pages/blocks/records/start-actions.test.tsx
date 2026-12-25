import type { QueryClient } from "@tanstack/react-query";
import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import type * as apiClient from "../../../api/client";
import { pageQuery } from "../../data";
import { close, openAt, PAGE } from "../../test-open";
import { useDialogs } from "../../../shell/dialog-test";
import type { Action } from "./data";
import { recordsQuery } from "./data";
import { ACTION } from "./fixtures";

vi.mock("../../../api/client", async (original) => {
  const module = await original<typeof apiClient>();
  return {
    ...module,
    api: module.createApi({
      baseUrl: "http://api.test",
      fetch: (request) => fetch(request),
    }),
  };
});
useDialogs();
afterEach(() => {
  close();
  vi.unstubAllGlobals();
});

const starting = (name: string, label: string, over: object = {}) =>
  ({
    name,
    label,
    roles: ["viewer"],
    does: "create",
    starts_from: "nothing",
    fields: [{ name: "title", type: "text", max: 80, required: true }],
    target: { connection: "shop", operation: "create_product" },
    ...over,
  }) as unknown as Action;
const CREATE = starting("create_product", "Create product", {
  entity: "shop.id",
});
const LOOK = starting("look_up_rates", "Look up rates", { does: "read" });

const show = (page: object, change?: (client: QueryClient) => void) =>
  openAt("/pages/sales/overview", (client) => {
    client.setQueryData(pageQuery(PAGE.path).queryKey, {
      ...PAGE,
      actions: [ACTION, CREATE, LOOK],
      parameter: { name: "partner", dimension: "shop.id", value: "a" },
      record_types: [
        { name: "note", entity: "shop.id", fields: ACTION.fields },
      ],
      ...page,
    });
    client.setQueryData(recordsQuery("note", ["a"], "person:viewer").queryKey, {
      records: [],
    });
    change?.(client);
  });
const starts = () => [
  ...document.querySelectorAll<HTMLButtonElement>("[data-start-action]"),
];
const said = () =>
  starts().map((each) => [
    each.textContent,
    each.classList.contains("primary"),
  ]);

/** Opening the page notes the visit, which is no press. */
const isVisit = (request: Request) =>
  new URL(request.url).pathname === "/api/v1/me/recents";

/** The api of one action: a send for each press, and what each gave back. */
function serve(result: (press: number) => object) {
  const posted: Record<string, unknown>[] = [];
  vi.stubGlobal("fetch", async (request: Request) => {
    const { pathname } = new URL(request.url);
    const headers = { "x-answered-for": "person:viewer:v1" };
    if (request.method === "POST" && !isVisit(request)) {
      posted.push((await request.json()) as Record<string, unknown>);
      return Response.json(
        { status: "pending", send_id: `s${String(posted.length)}` },
        { status: 202, headers },
      );
    }
    const send = /\/actions\/sends\/s(\d+)$/u.exec(pathname);
    return send === null
      ? Response.json({ error: "none", message: "No." }, { status: 404 })
      : Response.json(
          {
            send_id: `s${send[1] ?? ""}`,
            status: "done",
            effect: "all",
            reason: null,
            advice: null,
            requested_at: "2026-11-24T10:00:00Z",
            started_at: null,
            finished_at: "2026-11-24T10:00:01Z",
            answer: "shown",
            ...result(Number(send[1])),
          },
          { headers },
        );
  });
  return posted;
}
const title = () =>
  document.querySelector<HTMLInputElement>("dialog[open] [name=title]");
const type = (value: string) => {
  const box = title();
  if (box === null) throw new Error("No field");
  act(() => {
    Object.getOwnPropertyDescriptor(
      box instanceof HTMLTextAreaElement
        ? HTMLTextAreaElement.prototype
        : HTMLInputElement.prototype,
      "value",
    )?.set?.call(box, value);
    box.dispatchEvent(new Event("input", { bubbles: true }));
  });
};
const pressIn = async (name: string) => {
  const button = [
    ...document.querySelectorAll<HTMLButtonElement>("dialog[open] button"),
  ].find((each) => each.textContent === name);
  if (button === undefined) throw new Error(`Missing ${name}`);
  await act(async () => {
    button.click();
    await Promise.resolve();
  });
};
const panel = () => document.querySelector("dialog[open]")?.textContent ?? "";

it("stands over a records block in the file's order, no lookup filled, and no action that needs a row", async () => {
  await show({
    sections: [
      {
        blocks: [
          {
            records: {
              type: "note",
              actions: ["look_up_rates", "create_product", "add_note", "gone"],
            },
          },
        ],
      },
    ],
  });
  expect(said()).toEqual([
    ["Look up rates", false],
    ["Create product", true],
  ]);
});

it("stands with the page's own buttons, only those the api names", async () => {
  await show({ page_actions: ["create_product"] });
  expect(said()).toEqual([["Create product", true]]);
  expect(starts()[0]?.closest('[data-mb-part="actions"]')).not.toBeNull();
});

it("fills no button where a place has only lookups, but the one in their panel", async () => {
  await show({ page_actions: ["look_up_rates"] });
  expect(said()).toEqual([["Look up rates", false]]);
  act(() => starts()[0]?.click());
  expect(
    document
      .querySelector("dialog[open] button[type=submit]")
      ?.classList.contains("primary"),
  ).toBe(true);
});

/** A window under 640 pixels wide, as a phone's. */
const onPhone = () => {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: !/min-width|width >=/u.test(query) && /width/u.test(query),
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  }));
};

it("has one row on a phone: the first action, and a menu with the others", async () => {
  onPhone();
  await show({
    sections: [
      {
        blocks: [
          {
            records: {
              type: "note",
              actions: ["create_product", "look_up_rates"],
            },
          },
        ],
      },
    ],
  });
  const more = document.querySelector<HTMLButtonElement>("[data-block-more]");
  const row = more?.parentElement;
  expect(
    [...(row?.children ?? [])]
      .filter((each) => each.tagName === "BUTTON")
      .map((each) => each.textContent || each.getAttribute("aria-label")),
  ).toEqual([ACTION.label, "More actions"]);
  act(() => more?.click());
  expect(
    [...document.querySelectorAll("dialog[open] .pop-body button")].map(
      (each) => each.textContent,
    ),
  ).toEqual(["Create product", "Look up rates"]);
  // Its panel takes the menu's place.
  await pressIn("Create product");
  expect(document.querySelectorAll("dialog[open]")).toHaveLength(1);
  expect(title()).not.toBeNull();
});

it("closes a form with its page, and does not open it again on the way back", async () => {
  const { router } = await openAt("/pages/sales/overview", (client) => {
    client.setQueryData(pageQuery(PAGE.path).queryKey, {
      ...PAGE,
      actions: [CREATE],
      page_actions: ["create_product"],
    });
  });
  act(() => starts()[0]?.click());
  type("Linen");
  await act(() =>
    router.navigate({ to: "/pages/$", params: { _splat: "sales/other" } }),
  );
  expect(title()).toBeNull();
  await act(async () => {
    router.history.back();
    await router.load();
  });
  await vi.waitFor(() => {
    expect(starts()).toHaveLength(1);
  });
  expect(title()).toBeNull();
});

it("offers nothing to somebody who may run none", async () => {
  await show({
    actions: [],
    page_actions: ["create_product"],
    sections: [
      { blocks: [{ records: { type: "note", actions: ["create_product"] } }] },
    ],
  });
  expect(starts()).toEqual([]);
});

it("shows what a create gave back in the same panel, and starts another empty", async () => {
  const posted = serve(() => ({
    result: { product: "https://shop.example.com/p/1" },
    result_shape: [{ name: "product", type: "url" }],
  }));
  await show({ page_actions: ["create_product"] });
  act(() => starts()[0]?.click());
  type("Linen trousers");
  await pressIn("Create product");
  await vi.waitFor(() => {
    expect(panel()).toContain("Open on shop.example.com");
  });
  // It starts from nothing, so it names no row.
  expect(posted[0]).not.toHaveProperty("entity_key");
  // What came back stands first, and what was typed under a heading of its own.
  const lists = [...document.querySelectorAll("dialog[open] dl")].map((list) =>
    [...list.querySelectorAll("dt")].map((term) => term.textContent),
  );
  expect(lists).toEqual([["Product", "When"], ["Title"]]);
  expect(document.querySelector("dialog[open] h4")?.textContent).toBe(
    "What you sent",
  );
  expect(panel()).toContain(
    "The new row is in our numbers only after the next load.",
  );
  await pressIn("Create another");
  expect(title()?.value).toBe("");
  expect(panel()).not.toContain("shop.example.com");
  type("Linen shirt");
  await pressIn("Create product");
  await vi.waitFor(() => {
    expect(posted).toHaveLength(2);
  });
  expect(posted[1]).toMatchObject({ fields: { title: "Linen shirt" } });
  expect(posted[1]?.press_id).not.toBe(posted[0]?.press_id);
});

it("keeps a lookup's fields over its answer, asks no confirmation, and asks again", async () => {
  const posted = serve((press) => ({
    result: { rates: [{ zone: `Zone ${String(press)}` }] },
    result_shape: [
      {
        name: "rates",
        type: "table",
        columns: [{ name: "zone", type: "text" }],
      },
    ],
  }));
  await show({
    actions: [{ ...LOOK, confirm: true }],
    page_actions: ["look_up_rates"],
  });
  act(() => starts()[0]?.click());
  type("Aarhus");
  await pressIn("Look up rates");
  await vi.waitFor(() => {
    expect(panel()).toContain("Zone 1");
  });
  expect(title()?.value).toBe("Aarhus");
  expect(panel()).toContain("Title: Aarhus");
  type("Odense");
  await pressIn("Look up rates");
  await vi.waitFor(() => {
    expect(panel()).toContain("Zone 2");
  });
  expect(panel()).not.toContain("Zone 1");
  expect(posted.map(({ fields }) => fields)).toEqual([
    { title: "Aarhus" },
    { title: "Odense" },
  ]);
  expect(posted[1]?.press_id).not.toBe(posted[0]?.press_id);
});

it("says each choice a lookup was asked with on its own line, also one with a comma", async () => {
  serve(() => ({ result: { zone: "Zone 1" }, result_shape: [] }));
  await show({
    actions: [
      {
        ...LOOK,
        fields: [
          ...LOOK.fields,
          { name: "sizes", type: "list", options: ["s, m", "l"], max: 2 },
        ],
      },
    ],
    page_actions: ["look_up_rates"],
  });
  act(() => starts()[0]?.click());
  type("Aarhus");
  for (const box of document.querySelectorAll<HTMLInputElement>(
    "dialog[open] [name=sizes]",
  ))
    act(() => {
      box.click();
    });
  await pressIn("Look up rates");
  await vi.waitFor(() => {
    expect(panel()).toContain("Title: Aarhus");
  });
  const sizes = [...document.querySelectorAll("dialog[open] dl > div")].find(
    (row) => row.querySelector("dt")?.textContent === "Sizes",
  );
  expect(sizes?.querySelector("dd")?.textContent).toBe("S, m\nL");
  expect(panel()).not.toContain("S, m, L");
});

it("asks a lookup with a press of its own once its values differ from those last asked", async () => {
  const posted: Record<string, unknown>[] = [];
  vi.stubGlobal("fetch", async (request: Request) => {
    if (request.method !== "POST" || isVisit(request))
      return Response.json({}, { status: 404 });
    posted.push((await request.json()) as Record<string, unknown>);
    // The first answer is lost on the way, the next ones are refused for now.
    return posted.length === 1
      ? Response.json({ error: "unknown", message: "Lost." }, { status: 502 })
      : Response.json(
          { error: "rate_limited", message: `Wait ${String(posted.length)}.` },
          { status: 429 },
        );
  });
  await show({ page_actions: ["look_up_rates"] });
  act(() => starts()[0]?.click());
  const ask = async (value: string, says: string) => {
    if (title()?.value !== value) type(value);
    await pressIn("Look up rates");
    await vi.waitFor(() => {
      expect(panel()).toContain(says);
    });
  };
  await ask("Aarhus", "The answer was lost on the way.");
  await ask("Aarhus", "Wait 2.");
  await ask("Odense", "Wait 3.");
  await ask("Odense", "Wait 4.");
  // Changed and changed back while nothing was asked: the same ask still.
  type("Vejle");
  await ask("Odense", "Wait 5.");
  const presses = posted.map(({ press_id }) => press_id);
  expect(presses[1]).toBe(presses[0]);
  expect(presses[2]).not.toBe(presses[0]);
  expect(presses[3]).toBe(presses[2]);
  expect(presses[4]).toBe(presses[2]);
});

it("takes a lookup edited while it was asked as another one", async () => {
  const posted: Record<string, unknown>[] = [];
  let lose: () => void = () => undefined;
  vi.stubGlobal("fetch", async (request: Request) => {
    if (request.method !== "POST" || isVisit(request))
      return Response.json({}, { status: 404 });
    posted.push((await request.json()) as Record<string, unknown>);
    if (posted.length === 1)
      await new Promise<void>((resolve) => {
        lose = resolve;
      });
    return Response.json({ error: "unknown", message: "No." }, { status: 502 });
  });
  await show({ page_actions: ["look_up_rates"] });
  act(() => starts()[0]?.click());
  type("Aarhus");
  await pressIn("Look up rates");
  await vi.waitFor(() => {
    expect(posted).toHaveLength(1);
  });
  type("Odense");
  act(() => {
    lose();
  });
  await vi.waitFor(() => {
    expect(panel()).toContain("The answer was lost on the way.");
  });
  await pressIn("Look up rates");
  await vi.waitFor(() => {
    expect(posted).toHaveLength(2);
  });
  expect(posted[1]).toMatchObject({ fields: { title: "Odense" } });
  expect(posted[1]?.press_id).not.toBe(posted[0]?.press_id);
});

it("says of a lookup without an answer that nothing was changed, and lets it be asked again", async () => {
  serve(() => ({
    status: "unknown",
    effect: "unknown",
    advice:
      "It may have gone through. Check the service before doing it again.",
    answer: undefined,
  }));
  await show({ page_actions: ["look_up_rates"] });
  act(() => starts()[0]?.click());
  type("Aarhus");
  await pressIn("Look up rates");
  await vi.waitFor(() => {
    expect(panel()).toContain("No answer came back");
  });
  expect(panel()).toContain("Nothing was changed. You can ask again.");
  expect(panel()).not.toContain("It may have gone through");
  expect(title()?.value).toBe("Aarhus");
});
