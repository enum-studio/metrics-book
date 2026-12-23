import type { QueryClient } from "@tanstack/react-query";
import { act } from "react";
import { afterEach, expect, it } from "vitest";
import { meQuery } from "../api/account";
import type { operations } from "../api/schema";
import { actionSendQuery } from "../pages/blocks/table/action-send";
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
const tabs = () =>
  [...document.querySelectorAll('[aria-label="Whose sends"] a')].map((link) => [
    link.textContent,
    link.getAttribute("aria-current"),
  ]);

useDialogs();
afterEach(close);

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
    ["Order supplies", "", "Not done yetIt is being sent."],
  ]);
  // Only an administrator has everyone's, and who sent each.
  expect(tabs()).toEqual([]);
  expect(document.querySelector("main thead")?.textContent).not.toContain(
    "Who",
  );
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

it("opens a line in the result panel, and none that the api would not answer", async () => {
  await openAt("/sent", (client) => {
    seeded([
      sent("a"),
      sent("b", { on: { label: HIDDEN, visible: false }, opens: false }),
    ])(client);
    client.setQueryData(actionSendQuery("a").queryKey, {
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
  const panel = document.querySelector("dialog");
  // What the panel says is what the status answers, not what the line said.
  expect(panel?.querySelector("h3")?.textContent).toBe(
    "Only part of it was done",
  );
  expect(panel?.querySelector("h2")?.textContent).toBe(
    "Order supplies · Shelf A-14",
  );
});

it("names no period where nothing was sent, since sends are never deleted", async () => {
  await openAt("/sent", seeded([]));
  expect(document.querySelector("[data-empty-state] h2")?.textContent).toBe(
    "You have not sent anything",
  );
});
