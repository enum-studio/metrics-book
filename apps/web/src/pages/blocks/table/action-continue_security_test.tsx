/** A person continues a send: they see what goes, and only their yes to that sends it. */
import {
  notifyManager,
  QueryClient,
  QueryClientProvider,
} from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type * as apiClient from "../../../api/client";
import type { LeavingRow } from "../../../api/client";
import { accountQueryReference } from "../../../api/account-reference";
import { ActionDrawer } from "../records/action-drawer";
import { ACTION } from "../records/fixtures";
import { ContinueDialog } from "./action-continue";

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

const row = (price: string, digest: string): LeavingRow => ({
  read_at: "2026-12-24T09:12:00Z",
  digest,
  columns: [
    { name: "products.price", label: "Price", value: price, type: "number" },
  ],
});
const LOOK = {
  status: "dry_run",
  record: null,
  row: row("99", "now"),
  continues: {
    finished: ["Create the product"],
    fields: [{ name: "amount", type: "number", value: 20, unit: "EUR" }],
    changed: [] as { name: string; was: string }[],
    services: ["Example Shop"],
  },
};
const CHANGED = {
  ...LOOK,
  continues: {
    ...LOOK.continues,
    changed: [{ name: "products.price", was: "120" }],
  },
};
const PENDING = { status: "pending", send_id: "s2", record: null };
const refusal = (error: string, over: object = {}) => ({
  error,
  message: "This was continued already.",
  field: "send_id",
  value: "again",
  rule: "a rule",
  suggestion: "Look under Sent.",
  ...over,
});
const inADay = () => new Date(Date.now() + 86_000_000).toISOString();
const send = (send_id: string, over: object = {}) => ({
  send_id,
  status: "unknown",
  effect: "part",
  reason: "destination_refused",
  advice: null,
  requested_at: "2026-12-24T09:12:00Z",
  started_at: null,
  finished_at: "2026-12-24T09:12:02Z",
  continue_until: inADay(),
  ...over,
});

type Answer = [status: number, body: unknown];
const posted: Record<string, unknown>[] = [];
/** A dry run gives the look, each press the next answer, and the last one holds. */
function server({
  look = [200, LOOK],
  presses = [[202, PENDING]],
  reader = "person:kim:v1",
  first = {},
}: {
  look?: Answer;
  presses?: Answer[];
  reader?: string;
  /** How the first send differs. */
  first?: object;
} = {}) {
  posted.length = 0;
  vi.stubGlobal("fetch", async (request: Request) => {
    const headers = { "x-answered-for": reader };
    const url = new URL(request.url);
    const answer = ([status, body]: Answer) =>
      Response.json(body, { status, headers });
    if (url.pathname.endsWith("/continue")) {
      if (url.searchParams.get("dry_run") === "true") return answer(look);
      posted.push((await request.json()) as Record<string, unknown>);
      return answer(
        presses[Math.min(posted.length, presses.length) - 1] ?? look,
      );
    }
    if (url.pathname.endsWith("/actions/sends/s2"))
      return answer([
        200,
        send("s2", {
          status: "done",
          effect: "all",
          continues: "s1",
          continue_until: undefined,
        }),
      ]);
    if (url.pathname.endsWith("/actions/sends/s1"))
      return answer([200, send("s1", first)]);
    if (request.method === "POST")
      return answer([202, { ...PENDING, send_id: "s1" }]);
    return answer([404, { error: "not_found", message: "none" }]);
  });
}

let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});
const draw = (what: React.ReactNode) => {
  const client = new QueryClient();
  client.setQueryData(accountQueryReference.queryKey, {
    kind: "person",
    id: "kim",
  } as never);
  root = createRoot(document.body.appendChild(document.createElement("div")));
  act(() => {
    root?.render(
      <QueryClientProvider client={client}>{what}</QueryClientProvider>,
    );
  });
};
const onSent = vi.fn();
const show = () => {
  onSent.mockReset();
  draw(
    <ContinueDialog
      sendId="s1"
      label="Launch in shop"
      about={{ key: "P-1", name: "Red mug" }}
      close={() => undefined}
      onSent={onSent}
    />,
  );
};
const said = () => document.body.textContent;
const button = (name: string) =>
  [...document.querySelectorAll("button")].find(
    ({ textContent }) => textContent === name,
  );
const until = (holds: () => void) => vi.waitFor(holds, { timeout: 20_000 });
const press = async (name: string) => {
  await until(() => {
    expect(button(name)?.disabled).toBe(false);
  });
  await act(async () => {
    button(name)?.click();
    await new Promise<void>((resolve) => {
      notifyManager.schedule(resolve);
    });
  });
};

it("says what is done, what goes and what changed, and sends the digest that was shown", async () => {
  server({ look: [200, CHANGED] });
  show();
  await until(() => {
    expect(said()).toContain("Done already: Create the product");
  });
  expect(said()).toContain(
    "Price changed since you first sent this. Check the values, then confirm.",
  );
  expect(said()).toContain("120 to 99");
  expect(said()).toContain("20 EUR");
  expect(said()).toContain("Red mug");
  expect(said()).toContain("It is sent to Example Shop");
  // Nothing in it can be changed.
  expect(document.querySelector("input, textarea, select")).toBeNull();
  expect(posted).toEqual([]);
  await press("Confirm");
  await until(() => {
    expect(onSent).toHaveBeenCalledWith("s2");
  });
  expect(posted).toEqual([
    { press_id: expect.any(String) as string, row_digest: "now" },
  ]);
});

it("asks once more where the row changed meanwhile, under the same press", async () => {
  server({
    presses: [
      [409, refusal("actions.row_changed", { row: row("89", "later") })],
      [202, PENDING],
    ],
  });
  show();
  await press("Confirm");
  await until(() => {
    expect(said()).toContain("99 to 89");
  });
  expect(onSent).not.toHaveBeenCalled();
  await press("Confirm");
  await until(() => {
    expect(posted).toHaveLength(2);
  });
  expect(posted[1]).toEqual({
    press_id: posted[0]?.press_id,
    row_digest: "later",
  });
});

it("asks again under the same press after a lost answer, so nothing goes twice", async () => {
  server({
    presses: [
      [502, { error: "unavailable", message: "No answer." }],
      [202, PENDING],
    ],
  });
  show();
  await press("Confirm");
  await until(() => {
    expect(said()).toContain("It may have been sent.");
  });
  await press("Confirm");
  await until(() => {
    expect(onSent).toHaveBeenCalledWith("s2");
  });
  expect(posted[1]).toEqual(posted[0]);
});

it("asks to delete in so many words, and sends back what the api asked for", async () => {
  server({ look: [200, { ...LOOK, confirm: "seen" }] });
  show();
  await until(() => {
    expect(said()).toContain("This deletes something.");
  });
  expect(button("Confirm")).toBeUndefined();
  await press("Delete");
  await until(() => {
    expect(posted[0]).toMatchObject({ confirm: "seen" });
  });
});

it.each<[string, Parameters<typeof server>[0]]>([
  ["at once", { look: [409, refusal("actions.not_continued")] }],
  ["at the press", { presses: [[409, refusal("actions.not_continued")]] }],
])(
  "says why it is refused %s, and has nothing to confirm",
  async (_, given) => {
    server(given);
    show();
    if (given?.presses) await press("Confirm");
    await until(() => {
      expect(said()).toContain("This was continued already.Look under Sent.");
    });
    expect(button("Confirm")).toBeUndefined();
    expect(button("Close")).toBeDefined();
    expect(onSent).not.toHaveBeenCalled();
  },
);

it("shows nothing that was read for somebody else", async () => {
  server({ reader: "person:robin:v1" });
  show();
  await until(() => {
    expect(document.querySelector("[role=alert]")).not.toBeNull();
  });
  expect(said()).not.toMatch(/Price|20 EUR|Create the product/u);
  expect(button("Confirm")).toBeUndefined();
});

const panel = () => {
  const watched = vi.fn();
  draw(
    <ActionDrawer
      action={{
        ...ACTION,
        name: "launch_product",
        label: "Launch in shop",
        fields: [],
        target: { connection: "shop", handler: "launch_product" },
      }}
      entityKey="P-1"
      close={() => undefined}
      viewer="person:kim"
      onSent={watched}
    />,
  );
  return watched;
};

it("stands in the panel in the place of a new try, and shows the send that goes on", async () => {
  server();
  const watched = panel();
  // The action says confirm: true, so the panel asks before the first press.
  await press("Launch in shop");
  await press("Confirm Launch in shop");
  await until(() => {
    expect(button("Continue")).toBeDefined();
  });
  // Never beside each other: one starts over what the other goes on with.
  expect(button("Change and try again")).toBeUndefined();
  await press("Continue");
  await press("Confirm");
  await until(() => {
    expect(button("Done")).toBeDefined();
  });
  expect(button("Continue")).toBeUndefined();
  expect(watched.mock.calls).toEqual([["s1"], ["s2"]]);
});

it("offers no new try of one that was continued in another tab, and opens what goes on", async () => {
  server({
    first: {
      status: "failed",
      effect: "none",
      continue_until: undefined,
      continued_by: "s2",
    },
  });
  const watched = panel();
  // The action says confirm: true, so the panel asks before the first press.
  await press("Launch in shop");
  await press("Confirm Launch in shop");
  await until(() => {
    expect(said()).toContain(
      "You continued this. See the send that goes on from it.",
    );
  });
  expect(button("Change and try again")).toBeUndefined();
  expect(button("Continue")).toBeUndefined();
  await press("the send that goes on from it");
  await until(() => {
    expect(button("Done")).toBeDefined();
  });
  expect(watched.mock.calls).toEqual([["s1"], ["s2"]]);
});
