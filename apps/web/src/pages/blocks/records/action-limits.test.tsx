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
      left: {
        op: "<=",
        value: 640,
        total: "refunded",
        within: "7d",
        per: "person",
      },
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
  limits?: (Limits | null | Promise<Limits>)[];
  answers?: [status: number, body: unknown][];
  send?: {
    status: string;
    reason?: string;
    advice?: string;
    finished_at?: string;
    effect?: string;
    run?: object;
  };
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
      const found = await limits[Math.min(read++, limits.length - 1)];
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

function show(
  action = REFUND,
  close: () => void = () => undefined,
  onSent?: (sendId: string) => void,
) {
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  act(() => {
    root?.render(
      <QueryClientProvider client={new QueryClient()}>
        <ActionDrawer
          action={action}
          entityKey="10482"
          close={close}
          onSent={onSent}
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
      expect(described(input())).toBe("Your limits could not be read.");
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
  expect(button().textContent).toBe("Refund · 900 DKK");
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
  expect(button().textContent).toBe("Refund · 900 DKK");
  expect(button().disabled).toBe(false);
  expect(button().hasAttribute("aria-disabled")).toBe(false);
  expect(button().className).not.toContain("primary");
  expect(described(button())).toBe("260 DKK too much");
  expect(input().getAttribute("aria-invalid")).toBe("true");
  expect(document.querySelector("[aria-live=polite]")?.textContent).toBe(
    "260 DKK too much",
  );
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
      left: {
        op: "<=",
        value: 280,
        total: "refunded",
        within: "7d",
        per: "person",
      },
    },
  ],
};
it.each([
  [
    { status: "done", effect: "all", finished_at: "2026-12-23T18:43:00Z" },
    ["Done", "When", ":43", "280 DKK in 7 days"],
    "Done",
  ],
  // With no time of its finish, the time shown is when it was asked.
  [{ status: "done", effect: "all" }, ["Done", "When", ":42"], "Done"],
  [
    {
      status: "failed",
      effect: "none",
      reason: "destination_refused",
      advice: "The service refused it.",
    },
    ["Nothing was done", "The service refused it.", "When"],
    "Change and try again",
  ],
  [
    {
      status: "failed",
      effect: "part",
      reason: "destination_refused",
      advice: "Check the service before doing the rest.",
    },
    ["Only part of it was done", "Check the service before doing the rest."],
    "Close",
  ],
  [
    { status: "done", effect: "unknown", advice: "Look first." },
    ["We cannot tell if it went through", "Look first."],
    "Close",
  ],
  [
    {
      status: "unknown",
      effect: "unknown",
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
    ["Not done yet", "When", "Held from your limit"],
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

// The unit is the row's to say, so it is known only from the limits answer.
const BY_ROW = {
  ...REFUND,
  fields: [
    {
      name: "amount",
      type: "number",
      unit: { column: "currency" },
      required: true,
    },
  ],
} as Action;

it("keeps what was typed when the row's unit comes after it", async () => {
  let answer: (limits: Limits) => void = () => undefined;
  const late = new Promise<Limits>((resolve) => {
    answer = resolve;
  });
  server({ limits: [late], answers: [PENDING], send: { status: "pending" } });
  show(BY_ROW);
  const typedInto = input();
  await type("360");
  expect(button().textContent).toBe("Refund");
  answer(LIMITS);
  await until(() => {
    expect(button().textContent).toBe("Refund · 360 DKK");
  });
  expect(input()).toBe(typedInto);
  expect(input().value).toBe("360");
  await click();
  await until(() => {
    expect(posted).toHaveLength(1);
  });
  expect(posted[0]?.fields).toEqual({ amount: 360 });
});

it.each([
  ["declared", REFUND],
  ["the row's", BY_ROW],
])(
  "tries again after a failed send with a new press and what was typed, the unit %s",
  async (_, action) => {
    server({
      answers: [PENDING, PENDING],
      send: { status: "failed", effect: "none", reason: "destination_refused" },
    });
    show(action);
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
    expect(posted[1]?.fields).toEqual({ amount: 360 });
    expect(posted[1]?.press_id).not.toBe(posted[0]?.press_id);
  },
);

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

it("draws no limit line and says Save after a lost answer, also where it confirms", async () => {
  server({
    answers: [[502, { error: "unknown", message: "No answer." }], PENDING],
    send: { status: "pending" },
  });
  show({ ...REFUND, confirm: true });
  await until(() => {
    expect(text()).toContain("Up to 640 DKK");
  });
  await type("900");
  await click();
  expect(button().textContent).toBe("Confirm Refund · 900 DKK");
  await click();
  await until(() => {
    expect(text()).toContain("Do not reload or close this first.");
  });
  expect(button().textContent).toBe("Save");
  expect(text()).not.toContain("too much");
  expect(text()).not.toContain("left in");
  expect(input().hasAttribute("aria-invalid")).toBe(false);
  await click();
  await until(() => {
    expect(posted).toHaveLength(2);
  });
  expect(posted[1]?.press_id).toBe(posted[0]?.press_id);
});

it("reads the limits again after a refusal", async () => {
  server({
    limits: [LIMITS, after],
    answers: [[403, { error: "actions.refused", message: "Not that much." }]],
  });
  show();
  await until(() => {
    expect(text()).toContain("Up to 640 DKK");
  });
  await type("360");
  await click();
  await until(() => {
    expect(text()).toContain("80 DKK too much");
  });
});

it("says the api's no in place of the limit and can still be pressed", async () => {
  const said = "You cannot run Refund: nothing left of 5,000 DKK in 7 days.";
  server({ limits: [{ ...LIMITS, allowed: false, text: said }] });
  show();
  await until(() => {
    expect(text()).toContain(said);
  });
  await type("900");
  expect(text()).not.toContain("Up to");
  expect(text()).not.toContain("too much");
  expect(button().disabled).toBe(false);
  expect(button().className).not.toContain("primary");
  expect(described(button())).toBe(said);
  expect(described(input())).toBe(said);
});

it("says that other rules apply where there is no figure", async () => {
  server({ limits: [{ ...NONE, more_rules: true }] });
  show();
  await until(() => {
    expect(described(input())).toBe("more rules apply");
  });
});

it.each([
  ["3e-7", "0.0000002 DKK too much"],
  ["1.5e-7", "0.00000005 DKK too much"],
])("says how far %s is past a tiny limit", async (typed, said) => {
  const tiny = {
    ...(LIMITS.fields[0] as Limits["fields"][number]),
    per_press: { op: "<=" as const, value: 1e-7 },
    left: null,
    tighter: "per_press" as const,
  };
  server({ limits: [{ ...LIMITS, fields: [tiny] }] });
  show();
  await until(() => {
    expect(text()).toContain("Up to");
  });
  await type(typed);
  expect(text()).toContain(said);
});

const everyones = (limits: Limits): Limits => ({
  ...limits,
  fields: limits.fields.map((each) => ({
    ...each,
    left: each.left && { ...each.left, per: "everyone" },
  })),
});

it.each([
  ["unknown", "Held from everyone's limit"],
  ["done", "Left for everyone"],
])("names a shared total as everyone's when %s", async (status, term) => {
  server({
    limits: [everyones(LIMITS), everyones(after)],
    answers: [PENDING],
    send: { status, effect: status === "done" ? "all" : "unknown" },
  });
  show();
  await until(() => {
    expect(text()).toContain("left in 7 days for everyone");
  });
  await type("360");
  await click();
  await until(() => {
    expect(text()).toContain(term);
  });
  expect(text()).not.toContain("for you");
  expect(text()).not.toContain("your limit");
});

it.each([
  [{ presses_left: 2, presses_per: "person" as const }, "Times left for you2"],
  [
    { presses_left: 2, presses_per: "everyone" as const },
    "Times left for everyone2",
  ],
  [{ allowed: false, presses_left: 0 }, null],
])("says how many times are left of %o", async (answer, said) => {
  server({
    limits: [LIMITS, { ...after, ...answer }],
    answers: [PENDING],
    send: { status: "done", effect: "all" },
  });
  show();
  await until(() => {
    expect(text()).toContain("Up to 640 DKK");
  });
  await type("360");
  await click();
  await until(() => {
    expect(text()).toContain("280 DKK in 7 days");
  });
  if (said === null) expect(text()).not.toContain("Times left");
  else expect(text()).toContain(said);
});

const lessThan = (value: number): Limits => ({
  ...LIMITS,
  fields: LIMITS.fields.map((each) => ({
    ...each,
    left: each.left && { ...each.left, op: "<", value },
  })),
});

it("says under what is left of a total that may not all be taken", async () => {
  server({
    limits: [lessThan(640), lessThan(280)],
    answers: [PENDING],
    send: { status: "done", effect: "all" },
  });
  show();
  await until(() => {
    expect(text()).toContain("under 640 of 5,000 DKK left in 7 days");
  });
  await type("360");
  await click();
  await until(() => {
    expect(text()).toContain("Left for youunder 280 DKK in 7 days");
  });
});

it("names a queued send also where the panel closed before the answer", async () => {
  let answer: (response: Response) => void = () => undefined;
  const late = new Promise<Response>((resolve) => {
    answer = resolve;
  });
  vi.stubGlobal("fetch", (request: Request) =>
    request.method === "GET" ? Promise.resolve(Response.json(NONE)) : late,
  );
  const sent = vi.fn();
  show(REFUND, () => undefined, sent);
  await type("360");
  await click();
  act(() => root?.unmount());
  root = undefined;
  answer(Response.json(PENDING[1], { status: 202 }));
  await until(() => {
    expect(sent).toHaveBeenCalledWith("s1");
  });
});

it("takes back a delete's confirmation when Use changes the figure", async () => {
  server({
    answers: [
      [
        409,
        {
          error: "actions.unconfirmed",
          message: "This removes the refund.",
          value: "token",
        },
      ],
    ],
  });
  show({ ...REFUND, does: "delete" });
  await until(() => {
    expect(text()).toContain("Up to 640 DKK");
  });
  await type("900");
  await click();
  await until(() => {
    expect(button().textContent).toBe("Delete");
  });
  await click("Use 640 DKK");
  expect(button().textContent).toBe("Refund · 640 DKK");
  expect(text()).not.toContain("This removes the refund.");
});

it("keeps focus when waiting becomes done, and a double click does not close it", async () => {
  const send: { status: string; effect?: string } = { status: "pending" };
  const close = vi.fn();
  server({ answers: [PENDING], send });
  show(REFUND, close);
  await until(() => {
    expect(text()).toContain("Up to 640 DKK");
  });
  await type("360");
  await click();
  await until(() => {
    expect(text()).toContain("Not done yet");
  });
  const focused = button("Close");
  focused.focus();
  send.status = "done";
  send.effect = "all";
  await until(() => {
    expect(button("Done")).toBe(focused);
  });
  expect(document.activeElement).toBe(focused);
  await act(async () => {
    focused.dispatchEvent(
      new MouseEvent("click", { bubbles: true, detail: 2 }),
    );
    await Promise.resolve();
  });
  expect(close).not.toHaveBeenCalled();
  await click("Done");
  expect(close).toHaveBeenCalledOnce();
});

const NOTED = {
  ...REFUND,
  target: { connections: ["shop", "ledger"], handler: "refund" },
  fields: [{ name: "note", type: "text" }],
} as unknown as Action;

it("names the services it goes to and never a file or an operation", () => {
  server({ limits: [NONE] });
  show(NOTED);
  expect(text()).toContain("Goes to Shop and Ledger");
});

it("says a used-up count before the press where no field is a number", async () => {
  const said = "You cannot run Refund: nothing left of 3 times in 1 day.";
  server({ limits: [{ ...NONE, allowed: false, text: said }] });
  show(NOTED);
  await until(() => {
    expect(text()).toContain(said);
  });
  expect(button().disabled).toBe(false);
  expect(button().className).not.toContain("primary");
  expect(described(button())).toBe(said);
});

it("heads a done press with the action's own line", async () => {
  server({
    limits: [NONE],
    answers: [PENDING],
    send: { status: "done", effect: "all" },
  });
  show({ ...NOTED, done: "Refund sent" });
  await click();
  await until(() => {
    expect(text()).toContain("Refund sent");
  });
  expect(button("Done")).toBeDefined();
});
