import {
  notifyManager,
  QueryClient,
  QueryClientProvider,
} from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type * as apiClient from "../../../api/client";
import { ActionDrawer } from "./action-drawer";
import type { Limits } from "./action-limits";
import type { Action } from "./data";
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
HTMLDialogElement.prototype.showModal = function () {
  this.open = true;
};

let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

const REFUND = {
  ...ACTION,
  name: "refund",
  label: "Refund",
  summary: "The money goes back to the card.",
  confirm: false,
  target: { connection: "shop", operation: "refund" },
  fields: [{ name: "amount", type: "number", unit: "DKK", required: true }],
} as Action;

const LIMITS: Limits = {
  action: "refund",
  allowed: true,
  more_rules: false,
  presses_left: null,
  text: "",
  limits: [
    { subject: "fields.amount", op: "<=", value: 1000, unit: "DKK" },
    { subject: "totals.refunded", op: "<=", value: 5000, unit: "DKK" },
  ],
  fields: [
    {
      name: "amount",
      unit: "DKK",
      unit_column: null,
      per_press: { op: "<=", value: 1000 },
      left: { op: "<=", value: 640, total: "refunded", within: "7d" },
      tighter: "left",
    },
  ],
};
const NONE: Limits = { ...LIMITS, limits: [], fields: [] };

const posted: { fields: unknown; press_id: string }[] = [];
let answered = 0;
function server({
  limits = [LIMITS],
  answers = [],
  send,
}: {
  /** One for each reading; the last holds for the rest. */
  limits?: (Limits | null)[];
  answers?: [status: number, body: unknown][];
  send?: { status: string; reason?: string; advice?: string };
}) {
  posted.length = 0;
  answered = 0;
  let read = 0;
  vi.stubGlobal("fetch", async (request: Request) => {
    const path = new URL(request.url).pathname;
    if (path.startsWith("/api/v1/actions/sends/"))
      return Response.json({
        send_id: "s1",
        reason: null,
        advice: null,
        requested_at: "2026-12-23T18:42:00Z",
        started_at: null,
        finished_at: null,
        ...send,
      });
    if (request.method === "GET") {
      const found = limits[Math.min(read++, limits.length - 1)];
      answered += 1;
      return found
        ? Response.json(found)
        : Response.json({ error: "down", message: "No." }, { status: 500 });
    }
    posted.push((await request.json()) as (typeof posted)[number]);
    const [status, body] = answers.shift() ?? [500, {}];
    return Response.json(body, { status });
  });
}

function show(action = REFUND) {
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  act(() => {
    root?.render(
      <QueryClientProvider client={new QueryClient()}>
        <ActionDrawer
          action={action}
          entityKey="10482"
          close={() => undefined}
          viewer="person:viewer"
        />
      </QueryClientProvider>,
    );
  });
}
const text = () => document.body.textContent;
const until = (holds: () => void) => vi.waitFor(holds, { timeout: 20_000 });
const button = (name?: string) => {
  const found = [...document.querySelectorAll("button")].find((each) =>
    name === undefined ? each.type === "submit" : each.textContent === name,
  );
  if (!found) throw new Error(`No button ${name ?? "to submit"}`);
  return found;
};
const click = async (name?: string) => {
  await act(async () => {
    button(name).click();
    await new Promise<void>((resolve) => {
      notifyManager.schedule(resolve);
    });
  });
};
const input = () => {
  const found = document.querySelector<HTMLInputElement>("input[name=amount]");
  if (!found) throw new Error("No amount field");
  return found;
};
const type = async (value: string) => {
  await act(async () => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )?.set?.call(input(), value);
    input().dispatchEvent(new Event("input", { bubbles: true }));
    await Promise.resolve();
  });
};
const described = (element: Element) =>
  document.getElementById(element.getAttribute("aria-describedby") ?? "")
    ?.textContent;

it("says the tightest limit before anything is typed, then the others", async () => {
  server({});
  show();
  await until(() => {
    expect(text()).toContain("Up to 640 DKK");
  });
  expect(text()).toContain("1,000 DKK each time");
  expect(text()).toContain("640 of 5,000 DKK left in 7 days");
  expect(described(input())).toContain("Up to 640 DKK");
  expect(text()).toContain("The money goes back to the card.");
  expect(button().textContent).toBe("Refund");
});

it.each([
  ["no limit is known", NONE],
  ["the limits cannot be read", null],
])("draws no limit where %s", async (_, limits) => {
  server({ limits: [limits] });
  show();
  await until(() => {
    if (limits === null)
      expect(text()).toContain("Your limits could not be read.");
    else expect(answered).toBe(1);
  });
  // What was answered is drawn by now.
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 50));
  });
  await type("900");
  expect(text()).not.toContain("Up to");
  expect(text()).not.toContain("too much");
  expect(text().toLowerCase()).not.toContain("no limit");
  expect(text().toLowerCase()).not.toContain("unlimited");
  expect(button().textContent).toBe("Refund 900 DKK");
});

it("says how much too much it is and still sends when pressed", async () => {
  server({
    answers: [[403, { error: "actions.refused", message: "Not that much." }]],
  });
  show();
  await until(() => {
    expect(text()).toContain("Up to 640 DKK");
  });
  await type("900");
  expect(text()).toContain("260 DKK too much");
  expect(button().textContent).toBe("Refund 900 DKK");
  expect(button().disabled).toBe(false);
  expect(button().hasAttribute("aria-disabled")).toBe(false);
  expect(button().className).not.toContain("primary");
  expect(described(button())).toBe("260 DKK too much");
  await click();
  await until(() => {
    expect(text()).toContain("Not that much.");
  });
  expect(posted[0]?.fields).toEqual({ amount: 900 });
  await click("Use 640 DKK");
  expect(input().value).toBe("640");
  expect(text()).not.toContain("too much");
});

it.each([
  [
    "two number fields have a unit",
    [...REFUND.fields, { name: "shipping", type: "number", unit: "DKK" }],
  ],
  ["no number field has a unit", [{ name: "amount", type: "number" }]],
])("leaves the figure off the button where %s", async (_, fields) => {
  server({ limits: [NONE] });
  show({ ...REFUND, fields } as Action);
  await type("360");
  expect(button().textContent).toBe("Refund");
});

const PENDING: [number, unknown] = [
  202,
  { status: "pending", send_id: "s1", record: null },
];
const after: Limits = {
  ...LIMITS,
  fields: [
    {
      ...(LIMITS.fields[0] as Limits["fields"][number]),
      left: { op: "<=", value: 280, total: "refunded", within: "7d" },
    },
  ],
};
it.each([
  [{ status: "done" }, ["Done", "Sent", "280 DKK in 7 days"], "Done"],
  [
    {
      status: "failed",
      reason: "destination_refused",
      advice: "The service refused it.",
    },
    ["It did not go through", "The service refused it.", "Tried"],
    "Change and try again",
  ],
  [
    {
      status: "unknown",
      reason: "sender_failed",
      advice: "Check the service before doing it again.",
    },
    [
      "We cannot tell if it went through",
      "Check the service before doing it again.",
      "Held from your limit",
    ],
    "Close",
  ],
  [
    { status: "pending" },
    ["Not done yet", "Asked", "Held from your limit"],
    "Close",
  ],
])("shows what a press came to: %o", async (send, said, next) => {
  server({ limits: [LIMITS, after], answers: [PENDING], send });
  show();
  await until(() => {
    expect(text()).toContain("Up to 640 DKK");
  });
  await type("360");
  await click();
  await until(() => {
    for (const each of said) expect(text()).toContain(each);
    expect(button(next)).toBeDefined();
  });
  expect(text()).toContain("360 DKK");
  // Nothing sends again from a result.
  expect(document.querySelector("dialog button[type=submit]")).toBeNull();
});

it("tries again after a failed send with a new press and what was typed", async () => {
  server({
    answers: [PENDING, PENDING],
    send: { status: "failed", reason: "destination_refused" },
  });
  show();
  await until(() => {
    expect(text()).toContain("Up to 640 DKK");
  });
  await type("360");
  await click();
  await until(() => {
    expect(button("Change and try again")).toBeDefined();
  });
  await click("Change and try again");
  expect(input().value).toBe("360");
  await click();
  await until(() => {
    expect(posted).toHaveLength(2);
  });
  expect(posted[1]?.press_id).not.toBe(posted[0]?.press_id);
});

it("keeps the press and its warning after a lost answer", async () => {
  server({
    answers: [
      [502, { error: "unknown", message: "No answer." }],
      [202, PENDING[1]],
    ],
    send: { status: "pending" },
  });
  show();
  await until(() => {
    expect(text()).toContain("Up to 640 DKK");
  });
  await type("360");
  await click();
  await until(() => {
    expect(text()).toContain("Do not reload or close this first.");
  });
  expect(button().textContent).toBe("Save");
  await click();
  await until(() => {
    expect(posted).toHaveLength(2);
  });
  expect(posted[1]?.press_id).toBe(posted[0]?.press_id);
});
