import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type * as apiClient from "../api/client";
import { type Pin, pinsQuery } from "../saved/queries";
import { press, useDialogs } from "../shell/dialog-test";
import { type Choice, CustomizeKeyNumbers } from "./customize";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

// An absolute origin, so each request reaches the fetch a test spies on.
vi.mock("../api/client", async (importOriginal) => {
  const client = await importOriginal<typeof apiClient>();
  return {
    ...client,
    api: client.createApi({
      baseUrl: "https://app.example.test",
      fetch: (request) => fetch(request),
    }),
  };
});
useDialogs();

const METRICS: Choice[] = [
  { target: "shop.sales", label: "Net sales", area: "Sales" },
  { target: "shop.orders", label: "Orders", area: "Sales" },
  { target: "shop.returns", label: "Return rate", area: "Service" },
  { target: "shop.stock", label: "Stock value", area: "Warehouse" },
];
const STANDARD = ["shop.sales", "shop.orders"];
const pin = (target: string, position: number, hidden = false): Pin => ({
  kind: "metric",
  target,
  position,
  label: METRICS.find((each) => each.target === target)?.label ?? target,
  href: `/catalog/metrics/${target.replace(".", "/")}`,
  link_target: null,
  state: hidden ? "hidden" : "ok",
});

/** The pins as the api keeps them, and each write it was sent. */
let pins: Pin[];
let writes: unknown[];
let refuse: string | null;
/** Pins the api keeps that the person may not open: they count to the limit. */
let unseen: number;
/** Holds every write until it settles. */
let held: Promise<void> | undefined;
let found: string[];
let root: Root;
const closed = vi.fn();

beforeEach(() => {
  pins = [];
  writes = [];
  refuse = null;
  unseen = 0;
  held = undefined;
  found = [];
  closed.mockReset();
  vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(
    () => undefined,
  );
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const request = input instanceof Request ? input : new Request(input);
    const url = new URL(request.url);
    if (url.pathname === "/api/v1/search")
      return Response.json({
        anchors: found.map((target) => ({
          kind: "metric",
          id: `metric:${target}`,
          name: target.split(".")[1],
          summary: "",
          aliases: [],
          score: 1,
          from_template: false,
        })),
        mode: "words",
        truncated: false,
      });
    const answer = () =>
      Response.json({ items: pins, revision: `r${String(writes.length)}` });
    if (request.method === "GET") return answer();
    const body: unknown =
      request.method === "DELETE"
        ? Object.fromEntries(url.searchParams)
        : JSON.parse(await request.text());
    await held;
    if (refuse === request.method)
      return Response.json(
        { code: "saved.pin_limit", message: "You can pin 50 things." },
        { status: 409 },
      );
    if (request.method === "POST" && pins.length + unseen >= 50)
      return Response.json(
        {
          error: "pins.limit",
          message: "You can keep up to 50 pins.",
          field: null,
          value: 50,
          rule: null,
          suggestion: null,
        },
        { status: 409 },
      );
    writes.push([request.method, body]);
    const { target } = body as { target: string };
    if (request.method === "POST") pins = [...pins, pin(target, pins.length)];
    if (request.method === "DELETE")
      pins = pins.filter((each) => each.target !== target);
    return answer();
  });
});
afterEach(() => {
  act(() => {
    root.unmount();
  });
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

function open(own: Pin[] = [], standard = STANDARD) {
  pins = own;
  const client = new QueryClient({
    defaultOptions: { queries: { staleTime: Infinity, retry: false } },
  });
  client.setQueryData(pinsQuery.queryKey, { items: own, revision: "r0" });
  root = createRoot(document.body.appendChild(document.createElement("div")));
  act(() => {
    root.render(
      <QueryClientProvider client={client}>
        <CustomizeKeyNumbers
          standard={standard}
          metrics={METRICS}
          opener={null}
          onClose={closed}
        />
      </QueryClientProvider>,
    );
  });
}
const all = (selector: string, name: string) =>
  [...document.querySelectorAll(selector)].map((each) =>
    each.getAttribute(name),
  );
const chosen = () => all("[data-chosen]", "data-chosen");
const options = () => all("[data-option]", "data-option");
const field = () => {
  const input = document.querySelector<HTMLInputElement>("[role=combobox]");
  if (input === null) throw new Error("No search field");
  return input;
};
const type = (text: string) => {
  act(() => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )?.set?.call(field(), text);
    field().dispatchEvent(new Event("input", { bubbles: true }));
  });
};
const key = (name: string, target: EventTarget = field()) => {
  act(() => {
    press(name, target);
  });
};
const button = (name: string) => {
  const match = [...document.querySelectorAll("button")].find(
    (each) => (each.getAttribute("aria-label") ?? each.textContent) === name,
  );
  if (match === undefined) throw new Error(`No button ${name}`);
  return match;
};
const click = (name: string) => {
  act(() => {
    button(name).click();
  });
};
/** Waits in short steps: React draws nothing until an `act` ends. */
const until = (check: () => void) =>
  vi.waitFor(async () => {
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
    check();
  });
const saved = () =>
  until(() => {
    expect(closed).toHaveBeenCalledOnce();
  });

it("starts as the project's numbers, so adding one keeps the rest", async () => {
  open();
  expect(chosen()).toEqual(STANDARD);
  expect(document.activeElement).toBe(field());
  expect(options()).toEqual(["shop.returns", "shop.stock"]);
  type("stock");
  key("Enter");
  expect(chosen()).toEqual([...STANDARD, "shop.stock"]);
  expect(field().value).toBe("");
  expect(writes).toEqual([]);
  click("Save");
  await saved();
  expect(writes).toEqual(
    [...STANDARD, "shop.stock"].map((target) => [
      "POST",
      { kind: "metric", target },
    ]),
  );
});

it("finds a metric by its area at once, and by another name through the app's search", async () => {
  open();
  type("ware");
  expect(options()).toEqual(["shop.stock"]);
  found = ["shop.returns", "shop.unseen"];
  type("refunds");
  expect(options()).toEqual([]);
  await until(() => {
    expect(options()).toEqual(["shop.returns"]);
  });
});

it("picks with the arrow keys, and Enter on a chosen metric takes it off", () => {
  open();
  key("Enter");
  expect(chosen()).toEqual(STANDARD);
  key("ArrowUp");
  key("Enter");
  expect(chosen()).toEqual([...STANDARD, "shop.stock"]);
  type("sales");
  expect(options()).toEqual(["shop.sales", "shop.orders"]);
  key("ArrowDown");
  key("Enter");
  expect(chosen()).toEqual(["shop.sales", "shop.stock"]);
});

it("moves a row with the arrow keys, keeps focus on its handle and saves the order once", async () => {
  open([pin("shop.sales", 0), pin("shop.orders", 1), pin("shop.stock", 2)]);
  key("End", button("Move Net sales, 1 of 3"));
  expect(chosen()).toEqual(["shop.orders", "shop.stock", "shop.sales"]);
  expect(document.activeElement).toBe(button("Move Net sales, 3 of 3"));
  click("Remove Orders");
  expect(document.activeElement).toBe(button("Remove Stock value"));
  click("Save");
  await saved();
  expect(writes).toEqual([
    ["DELETE", { kind: "metric", target: "shop.orders" }],
    [
      "PUT",
      {
        order: [
          { kind: "metric", target: "shop.stock" },
          { kind: "metric", target: "shop.sales" },
        ],
        revision: "r1",
      },
    ],
  ]);
});

it("goes back to the standard numbers by keeping no pinned metric", async () => {
  open([pin("shop.stock", 0), pin("shop.sales", 1)]);
  click("Back to the standard numbers");
  expect(chosen()).toEqual(STANDARD);
  expect(() => button("Back to the standard numbers")).toThrow();
  expect(document.activeElement).toBe(field());
  click("Save");
  await saved();
  expect(writes).toEqual([
    ["DELETE", { kind: "metric", target: "shop.stock" }],
    ["DELETE", { kind: "metric", target: "shop.sales" }],
  ]);
});

it("changes nothing on Cancel", () => {
  open([pin("shop.stock", 0)]);
  click("Remove Stock value");
  click("Save");
  expect(closed).not.toHaveBeenCalled();
  click("Cancel");
  expect(closed).toHaveBeenCalledOnce();
  expect(writes).toEqual([]);
});

it("keeps the choice open with the reason when the api refuses it", async () => {
  open([pin("shop.sales", 0), pin("shop.hidden", 1, true)]);
  expect(
    document.querySelector("[data-chosen='shop.hidden']")?.textContent,
  ).toContain("Hidden for you");
  type("stock");
  key("Enter");
  refuse = "POST";
  click("Save");
  await until(() => {
    expect(document.querySelector("[role=alert]")?.textContent).toContain(
      "You can pin 50 things.",
    );
  });
  expect(closed).not.toHaveBeenCalled();
  expect(chosen()).toEqual(["shop.sales", "shop.hidden", "shop.stock"]);
});

it("stops at the 8 numbers the home draws, until one is removed", () => {
  open(
    [],
    [...STANDARD, ...["a", "b", "c", "d", "e", "f"].map((n) => `shop.${n}`)],
  );
  expect(document.querySelector("[data-full]")?.textContent).toBe(
    "Home shows 8 numbers. Remove one to add another.",
  );
  type("stock");
  expect(all("[data-option]", "aria-disabled")).toEqual(["true"]);
  key("Enter");
  expect(chosen()).toHaveLength(8);
  click("Remove Orders");
  expect(document.querySelector("[data-full]")).toBeNull();
  key("Enter");
  expect(chosen()).toHaveLength(8);
  expect(chosen()).toContain("shop.stock");
});

it("holds the choice and stays open while it saves", async () => {
  const { promise, resolve } = Promise.withResolvers<undefined>();
  held = promise;
  open([pin("shop.sales", 0), pin("shop.orders", 1)]);
  click("Remove Orders");
  click("Save");
  await until(() => {
    expect(button("Saving")).toBeDefined();
  });
  click("Saving");
  click("Remove Net sales");
  click("Cancel");
  click("Close");
  expect(closed).not.toHaveBeenCalled();
  expect(chosen()).toEqual(["shop.sales"]);
  resolve(undefined);
  await saved();
  expect(writes).toEqual([
    ["DELETE", { kind: "metric", target: "shop.orders" }],
  ]);
});

const pages = (count: number): Pin[] =>
  Array.from({ length: count }, (_, index) => ({
    ...pin(`page/${String(index)}`, index + 1),
    kind: "page",
  }));

it("swaps a metric at the pin limit by removing first", async () => {
  open([pin("shop.sales", 0), ...pages(49)]);
  click("Remove Net sales");
  type("stock");
  key("Enter");
  click("Save");
  await saved();
  expect(writes).toEqual([
    ["DELETE", { kind: "metric", target: "shop.sales" }],
    ["POST", { kind: "metric", target: "shop.stock" }],
  ]);
});

it("makes room first when pins the person cannot see fill the limit", async () => {
  // 46 shown and 4 the person may no longer open: the api holds 50.
  open([pin("shop.sales", 0), ...pages(45)]);
  unseen = 4;
  click("Remove Net sales");
  type("stock");
  key("Enter");
  click("Save");
  await saved();
  expect(writes).toEqual([
    ["DELETE", { kind: "metric", target: "shop.sales" }],
    ["POST", { kind: "metric", target: "shop.stock" }],
  ]);
});

it("writes nothing when the choice cannot fit the pin limit", async () => {
  open(pages(49));
  type("stock");
  key("Enter");
  click("Save");
  await until(() => {
    expect(document.querySelector("[role=alert]")?.textContent).toContain(
      "You can keep up to 50 pins.",
    );
  });
  expect(writes).toEqual([]);
});

it("keeps the choice when a drag that starts in the panel ends on the backdrop", () => {
  open();
  const dialog = document.querySelector("dialog");
  const point = (type: string, target: Element | null | undefined) => {
    act(() => {
      target?.dispatchEvent(new MouseEvent(type, { bubbles: true }));
    });
  };
  point("pointerdown", document.querySelector("[data-handle]"));
  point("click", dialog);
  expect(closed).not.toHaveBeenCalled();
  point("pointerdown", dialog);
  point("click", dialog);
  expect(closed).toHaveBeenCalledOnce();
});

it("empties the list where the project names no key numbers", async () => {
  open([pin("shop.stock", 0)], []);
  click("Remove Stock value");
  expect(document.activeElement).toBe(field());
  click("Save");
  await saved();
  expect(writes).toEqual([
    ["DELETE", { kind: "metric", target: "shop.stock" }],
  ]);
});
