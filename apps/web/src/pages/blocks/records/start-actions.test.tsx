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

/** The api of one action: a send for each press, and what each gave back. */
function serve(result: (press: number) => object) {
  const posted: Record<string, unknown>[] = [];
  vi.stubGlobal("fetch", async (request: Request) => {
    const { pathname } = new URL(request.url);
    const headers = { "x-answered-for": "person:viewer:v1" };
    if (request.method === "POST") {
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

it("stands over a records block in the file's order, the first one filled, and no action that needs a row", async () => {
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
    ["Look up rates", true],
    ["Create product", false],
  ]);
});

it("stands with the page's own buttons, only those the api names", async () => {
  await show({ page_actions: ["create_product"] });
  expect(said()).toEqual([["Create product", true]]);
  expect(starts()[0]?.closest('[data-mb-part="actions"]')).not.toBeNull();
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
