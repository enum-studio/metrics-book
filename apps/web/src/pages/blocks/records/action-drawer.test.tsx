import { notifyManager, QueryClient } from "@tanstack/react-query";
import { QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type * as apiClient from "../../../api/client";
import { ActionDrawer } from "./action-drawer";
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
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const sent: Record<string, unknown>[] = [];
function answering(...answers: [status: number, body: unknown][]) {
  sent.length = 0;
  vi.stubGlobal("fetch", async (request: Request) => {
    // What is left of its limits is read before the press; here nothing answers.
    if (request.method === "GET") return Response.json({}, { status: 404 });
    sent.push((await request.json()) as Record<string, unknown>);
    const [status, body] = answers.shift() ?? [500, {}];
    return Response.json(body, { status });
  });
}

const REMOVE = {
  ...ACTION,
  name: "remove_task",
  label: "Remove task",
  does: "delete",
  target: { connection: "crm" },
  fields: [{ name: "note", type: "text", max: 20 }],
} as unknown as Action;

function show() {
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  act(() => {
    root?.render(
      <QueryClientProvider client={new QueryClient()}>
        <ActionDrawer
          action={REMOVE}
          entityKey="P-1"
          close={() => undefined}
          viewer="person:viewer"
        />
      </QueryClientProvider>,
    );
  });
}
const button = () => {
  const found = document.querySelector<HTMLButtonElement>(
    "dialog button[type=submit]",
  );
  if (!found) throw new Error("No button");
  return found;
};
const press = async () => {
  await act(async () => {
    button().click();
    await new Promise<void>((resolve) => {
      notifyManager.schedule(resolve);
    });
  });
};
// The button alone waits half of the second vi.waitFor gives by default.
const until = (holds: () => void) => vi.waitFor(holds, { timeout: 20_000 });
const settled = () =>
  until(() => {
    expect(button().textContent).not.toBe("Saving");
  });
const UNCONFIRMED = {
  error: "actions.unconfirmed",
  message: "This deletes task P-1.",
  value: "token",
};

it("does not let the press that asked to delete also confirm it", async () => {
  answering([409, UNCONFIRMED], [200, { status: "done" }]);
  show();
  await press();
  await until(() => {
    expect(document.body.textContent).toContain("This deletes task P-1.");
  });
  expect(button().textContent).toBe("Delete");
  expect(button().className).toContain("destructive");
  expect(button().className).not.toContain("primary");
  expect(button().disabled).toBe(true);
  await press();
  expect(sent).toHaveLength(1);
  await until(() => {
    expect(button().disabled).toBe(false);
  });
  await press();
  await until(() => {
    expect(sent).toHaveLength(2);
  });
  expect(sent[1]).toMatchObject({ confirm: "token" });
  expect(sent[1]?.press_id).toBe(sent[0]?.press_id);
});

it("keeps the press of a write whose answer was lost, also after its values changed", async () => {
  answering(
    [502, { error: "unknown", message: "No answer." }],
    [409, { error: "actions.press_reused", message: "Used." }],
  );
  show();
  await press();
  await until(() => {
    expect(document.body.textContent).toContain("It may have been sent.");
  });
  const note = document.querySelector<HTMLInputElement>("[name=note]");
  act(() => {
    if (note === null) throw new Error("No field");
    note.value = "Other";
    note.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await press();
  await until(() => {
    expect(sent).toHaveLength(2);
  });
  // Another press could do it a second time.
  expect(sent[1]?.press_id).toBe(sent[0]?.press_id);
});

it("still says it may have been sent after a later try is refused", async () => {
  answering(
    [502, { error: "unknown", message: "No answer." }],
    [429, { error: "rate_limited", message: "Wait a little." }],
  );
  show();
  await press();
  await settled();
  await until(() => {
    expect(document.body.textContent).toContain("It may have been sent.");
  });
  await press();
  await until(() => {
    expect(document.body.textContent).toContain("Wait a little.");
  });
  expect(document.body.textContent).toContain("It may have been sent.");
});
