import { QueryClient } from "@tanstack/react-query";
import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { api } from "../../api/client";
import { close, openAt } from "../../pages/test-open";
import { useDialogs } from "../../shell/dialog-test";
import { sourcesQuery, type Sources } from "./queries";
import { chainQuery } from "./run-now";

vi.mock("./period", async (original) => ({
  ...(await original<typeof import("./period")>()),
  readerZone: () => "Europe/Copenhagen",
}));

useDialogs();
afterEach(() => {
  close();
  vi.restoreAllMocks();
});

type Chain = Awaited<ReturnType<NonNullable<typeof chainQuery.queryFn>>>;
type State = NonNullable<Chain["request"]>["state"];

const RUN = "6f1c0a52-1f3a-4a63-9a53-5a7cf5b5d0aa";
const SOURCES: Sources = {
  truncated: false,
  can_start_run: true,
  sources: [
    {
      id: "source:sample",
      name: "sample",
      label: "Commerce feed",
      description: null,
      history_visible: true,
      resources: [],
      refresh_schedules: [],
    },
  ],
};
const chain = (
  state: State | null,
  start: Partial<Chain["start"]> = {},
): Chain => ({
  request: state && {
    id: RUN,
    state,
    requested_at: "2026-11-24T11:58:00Z",
    started_at: null,
    finished_at: null,
  },
  start: {
    replaces: null,
    rollback_run: null,
    usual_seconds: 720,
    alert_rules: 0,
    syncs: 0,
    ...start,
  },
});

let client: QueryClient;
const show = (status: Chain | null, sources = SOURCES) =>
  openAt("/catalog/data-sources", (opened) => {
    client = opened;
    opened.setQueryData(sourcesQuery.queryKey, sources);
    if (status) opened.setQueryData(chainQuery.queryKey, status);
  });
const area = () => document.querySelector(".source-run-now");
// The shell keeps closed dialogs of its own.
const dialog = () => document.querySelector("dialog[open]");
const settled = () =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
const press = async (name: string) => {
  await act(async () => {
    for (const button of document.querySelectorAll("button"))
      if (button.textContent === name) button.click();
    await Promise.resolve();
  });
  await settled();
};
/** What the api answers a start with. */
const answers = (status: number, body: object, headers = {}) =>
  vi.spyOn(api, "POST").mockResolvedValue({
    ...(status < 400 ? { data: body } : { error: body }),
    response: new Response(null, { status, headers }),
  });

it("offers a run only to a reader the api lets start one", async () => {
  await show(chain("passed"), { ...SOURCES, can_start_run: false });
  expect(area()).toBeNull();
  close();
  await show(chain("passed"), { ...SOURCES, can_start_run: undefined });
  expect(area()).toBeNull();
  close();
  for (const state of [null, "passed", "failed", "skipped"] as const) {
    await show(chain(state));
    expect(area()?.textContent).toBe("Start a run now");
    expect(area()?.querySelector("button")?.disabled).toBe(false);
    close();
  }
});

it.each([
  ["requested", "Run requested 12:58"],
  ["running", "A run is in progress"],
  ["stopped", "The run stopped before it finished"],
] as const)("says a run is %s and offers no other", async (state, words) => {
  await show(chain(state));
  expect(area()?.querySelector('[role="status"]')?.textContent).toBe(words);
  expect(area()?.querySelector("button")?.disabled).toBe(true);
});

it("asks with one line, and adds only what the person has to weigh", async () => {
  await show(chain("passed"));
  await press("Start a run now");
  expect(dialog()?.textContent).toContain(
    "Loads every source, rebuilds the models and publishes the reports. Usually takes 12 min.",
  );
  expect(dialog()?.querySelector("li")).toBeNull();
  close();

  await show(
    chain("passed", {
      replaces: "2026-11-24T12:05:00.000Z",
      rollback_run: RUN,
      usual_seconds: null,
      alert_rules: 4,
      syncs: 1,
    }),
  );
  await press("Start a run now");
  expect(dialog()?.textContent).not.toContain("Usually takes");
  expect(
    [...(dialog()?.querySelectorAll("li") ?? [])].map(
      (line) => line.textContent,
    ),
  ).toEqual([
    "Takes the place of the run planned for 13:05",
    "Replaces the earlier build that a rollback brought back",
    "Checks 4 alert rules, which may send messages",
    "Starts 1 sync that sends rows to other systems",
  ]);
});

it("confirms exactly what the dialog showed, then closes", async () => {
  const post = answers(202, {
    request_id: RUN,
    replaces: null,
    alert_rules: 0,
    syncs: 0,
  });
  const replaces = "2026-11-24T12:05:00.000Z";
  await show(chain("passed", { replaces, rollback_run: RUN }));
  await press("Start a run now");
  expect(post).not.toHaveBeenCalled();
  await press("Start the run");
  expect(post).toHaveBeenCalledExactlyOnceWith("/api/v1/ops/chain", {
    body: { confirm: { replaces, rollback_run: RUN } },
  });
  expect(dialog()).toBeNull();
  close();

  await show(chain("passed"));
  await press("Start a run now");
  await press("Start the run");
  expect(post).toHaveBeenLastCalledWith("/api/v1/ops/chain", { body: {} });
});

const refusal = (error: string, value: string | number | null = null) => ({
  error,
  message: "Run mb ops refresh in stack.yml",
  field: "x",
  value,
  rule: "r",
  suggestion: "Raise manual_runs_per_day in stack.yml.",
});

it.each([
  [409, refusal("ops_busy", RUN), "A run is already in progress", false],
  [409, refusal("rollback_pending"), "A rollback is in progress", false],
  [409, refusal("chain_limit", 10), "More can start from 01:00", false],
  [409, refusal("chain_limit", 0), "Runs by hand are turned off", false],
  [409, refusal("chain_limit_unset"), "Runs cannot start yet", false],
  [409, refusal("confirmation_required"), "Something changed", true],
  [429, refusal("ops_rate_limited"), "Try again in 20 min", true],
  // Nobody knows whether these started: no button sends another.
  [503, refusal("ops_write_uncertain", RUN), "The run may have started", false],
  [502, refusal("internal"), "The run may have started", false],
] as const)(
  "answers a %i with words of its own and, where it helps, the button",
  async (status, body, words, again) => {
    const post = answers(status, body, { "Retry-After": "1200" });
    await show(chain("passed"));
    await press("Start a run now");
    await press("Start the run");
    const text = dialog()?.textContent ?? "";
    expect(text).toContain(words);
    expect(text).not.toMatch(/mb ops|stack\.yml|manual_runs/u);
    expect(text.includes("Start the run")).toBe(again);
    expect(dialog()?.querySelector('[role="alert"]')).not.toBeNull();
    expect(post).toHaveBeenCalledOnce();
  },
);

it("treats a lost connection as a run that may have started", async () => {
  vi.spyOn(api, "POST").mockRejectedValue(new TypeError("Failed to fetch"));
  await show(chain("passed"));
  await press("Start a run now");
  await press("Start the run");
  expect(dialog()?.textContent).toContain("The run may have started");
  expect(dialog()?.textContent).not.toContain("Start the run");
});

it("reads the sources again while a run goes and once when it ends", async () => {
  await show(chain("requested"));
  const invalidate = vi.spyOn(client, "invalidateQueries");
  const told = async (state: State) => {
    invalidate.mockClear();
    await act(async () => {
      vi.setSystemTime(Date.now() + 10_000);
      client.setQueryData(chainQuery.queryKey, chain(state));
      await Promise.resolve();
    });
    await settled();
    return invalidate.mock.calls.length;
  };
  expect(await told("running")).toBe(1);
  expect(await told("running")).toBe(1);
  expect(await told("passed")).toBe(1);
  expect(await told("passed")).toBe(0);
});
