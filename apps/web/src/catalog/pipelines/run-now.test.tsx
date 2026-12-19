import { onlineManager, type QueryClient } from "@tanstack/react-query";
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
  onlineManager.setOnline(true);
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
    blocked: null,
    ...start,
  },
});

let client: QueryClient;
/** What the api holds now: null for a read that fails. */
let held: Chain | null;
/** The paths read since the page opened. */
let reads: string[];
const show = (
  status: Chain | null,
  sources = SOURCES,
  seed: (opened: QueryClient) => void = () => undefined,
) => {
  held = status;
  reads = [];
  vi.spyOn(api, "GET").mockImplementation(((path: string) => {
    reads.push(path);
    if (!path.endsWith("/ops/chain"))
      // Like the api's, no two answers of the sources are the same.
      return Promise.resolve({
        data: {
          ...sources,
          sources: sources.sources.map((source) => ({
            ...source,
            description: `Read ${String(reads.length)}`,
          })),
        },
        response: new Response(),
      });
    return held
      ? Promise.resolve({ data: held, response: new Response() })
      : Promise.reject(new TypeError("Failed to fetch"));
  }) as typeof api.GET);
  return openAt("/catalog/data-sources", (opened) => {
    client = opened;
    opened.setQueryData(sourcesQuery.queryKey, sources);
    if (status) opened.setQueryData(chainQuery.queryKey, status);
    seed(opened);
  });
};
const area = () => document.querySelector(".source-run-now");
const words = () => area()?.querySelector('[role="status"]')?.textContent;
const off = () =>
  area()?.querySelector("button")?.getAttribute("aria-disabled") === "true";
// The shell keeps closed dialogs of its own.
const dialog = () => document.querySelector("dialog[open]");
/**
 * Waits until the page shows what has been answered. An answer reaches the page
 * through timers the query client sets only after the answer's promises ran, so a
 * single timer set here could fire before them.
 */
const settled = async () => {
  for (let turn = 0; turn < 5; turn += 1)
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
};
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
    expect(off()).toBe(false);
    close();
  }
});

it.each([
  ["requested", "Run requested 12:58"],
  ["running", "A run is in progress"],
  ["stopped", "The run stopped before it finished"],
] as const)("says a run is %s and offers no other", async (state, text) => {
  await show(chain(state));
  expect(words()).toBe(text);
  expect(off()).toBe(true);
  await press("Start a run now");
  expect(dialog()).toBeNull();
});

it("says so when a requested run has not started after five minutes", async () => {
  for (const [at, text] of [
    ["11:55", "Run requested 12:55"],
    ["11:54", "Run requested 12:54, but it has not started yet"],
  ] as const) {
    const status = chain("requested");
    if (status.request) status.request.requested_at = `2026-11-24T${at}:00Z`;
    await show(status);
    expect(words()).toBe(text);
    expect(off()).toBe(true);
    close();
  }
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
  [
    409,
    refusal("chain_limit", 10),
    "More can start from tomorrow 01:00",
    false,
  ],
  [409, refusal("chain_limit", 0), "Runs by hand are turned off", false],
  [409, refusal("chain_limit_unset"), "Runs cannot start yet", false],
  [409, refusal("confirmation_required"), "Something changed", true],
  [429, refusal("ops_rate_limited"), "Try again in 20 min", true],
  // Nobody knows whether these started: no button sends another.
  [503, refusal("ops_write_uncertain", RUN), "The run may have started", false],
  [502, refusal("internal"), "The run may have started", false],
] as const)(
  "answers a %i with words of its own and, where it helps, the button",
  async (status, body, said, again) => {
    const post = answers(status, body, { "Retry-After": "1200" });
    await show(chain("passed"));
    await press("Start a run now");
    await press("Start the run");
    const text = dialog()?.textContent ?? "";
    expect(text).toContain(said);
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

it("starts nothing later when the connection comes back", async () => {
  await show(chain("passed"));
  await press("Start a run now");
  const post = vi
    .spyOn(api, "POST")
    .mockRejectedValue(new TypeError("Failed to fetch"));
  held = null;
  onlineManager.setOnline(false);
  await press("Start the run");
  expect(dialog()?.textContent).toContain("The run may have started");
  await press("Done");
  // Nobody knows how the runs stand, so the page offers no other.
  expect(words()).toBe("Cannot tell whether a run is in progress");
  expect(off()).toBe(true);
  onlineManager.setOnline(true);
  await settled();
  expect(post).toHaveBeenCalledOnce();
});

it("keeps what it showed, and asks again when the api knows better", async () => {
  await show(chain("passed"));
  await press("Start a run now");
  const replaces = "2026-11-24T12:05:00.000Z";
  const later = chain("passed", { replaces });
  held = later;
  await act(async () => {
    client.setQueryData(chainQuery.queryKey, later);
    await Promise.resolve();
  });
  await settled();
  expect(dialog()?.querySelector("li")).toBeNull();

  const post = answers(409, refusal("confirmation_required"));
  await press("Start the run");
  expect(post).toHaveBeenLastCalledWith("/api/v1/ops/chain", { body: {} });
  expect(dialog()?.textContent).toContain("Something changed");
  expect(dialog()?.querySelector("li")?.textContent).toContain("13:05");
  await press("Start the run");
  expect(post).toHaveBeenLastCalledWith("/api/v1/ops/chain", {
    body: { confirm: { replaces } },
  });
});

it("opens on what holds now, not on what the page read before", async () => {
  await show(chain("passed"));
  held = chain("passed", { alert_rules: 2 });
  await press("Start a run now");
  expect(dialog()?.textContent).toContain("Checks 2 alert rules");
  await press("Cancel");
  held = chain("running");
  await press("Start a run now");
  expect(dialog()).toBeNull();
  expect(words()).toBe("A run is in progress");
});

it("says on the page how a start went whose dialog was closed", async () => {
  await show(chain("passed"));
  await press("Start a run now");
  let answer: (value: never) => void = () => undefined;
  vi.spyOn(api, "POST").mockReturnValue(
    new Promise<never>((resolve) => {
      answer = resolve;
    }),
  );
  await press("Start the run");
  await press("Cancel");
  expect(dialog()).toBeNull();
  expect(words()).toBe("Starting a run");
  expect(off()).toBe(true);
  answer({
    error: refusal("chain_limit", 10),
    response: new Response(null, { status: 409 }),
  } as never);
  await settled();
  expect(words()).toBe("Today's runs by hand are used up");

  // A run that comes and goes leaves nothing of it.
  for (const [state, said] of [
    ["running", "A run is in progress"],
    ["passed", ""],
  ] as const) {
    await act(async () => {
      client.setQueryData(chainQuery.queryKey, chain(state));
      await Promise.resolve();
    });
    await settled();
    expect(words()).toBe(said);
  }
  expect(off()).toBe(false);
});

it("asks nothing again when it cannot read what changed", async () => {
  const post = answers(409, refusal("confirmation_required"));
  await show(chain("passed"));
  await press("Start a run now");
  held = null;
  await press("Start the run");
  expect(dialog()).toBeNull();
  expect(words()).toBe("No run was started");
  expect(off()).toBe(true);
  expect(post).toHaveBeenCalledOnce();
});

it("says at once that a run was requested, and keeps the focus", async () => {
  answers(202, { request_id: RUN, replaces: null, alert_rules: 0, syncs: 0 });
  await show(chain("passed"));
  const button = area()?.querySelector("button");
  button?.focus();
  await press("Start a run now");
  held = null;
  await press("Start the run");
  expect(words()).toMatch(/^Run requested/u);
  expect(off()).toBe(true);
  expect(document.activeElement).toBe(button);
});

it("takes no answer from before the start for the state after it", async () => {
  answers(202, { request_id: RUN, replaces: null, alert_rules: 0, syncs: 0 });
  await show(chain("passed"));
  await press("Start a run now");
  let late: (value: never) => void = () => undefined;
  vi.mocked(api.GET).mockReturnValue(
    new Promise<never>((resolve) => {
      late = resolve;
    }),
  );
  const old = client.query(chainQuery).catch(() => undefined);
  expect(client.isFetching({ queryKey: chainQuery.queryKey })).toBe(1);
  await press("Start the run");
  late({ data: chain("passed"), response: new Response() } as never);
  await old;
  await settled();
  expect(words()).toMatch(/^Run requested/u);
  expect(off()).toBe(true);
});

it("shows the button, held, when the runs cannot be read", async () => {
  await show(null, SOURCES, (opened) => {
    opened.setQueryDefaults(chainQuery.queryKey, { enabled: true });
  });
  await settled();
  expect(words()).toBe("Cannot tell whether a run is in progress");
  expect(off()).toBe(true);
});

it("asks every ten seconds while a run goes, and never after one", () => {
  const every = chainQuery.refetchInterval as unknown as (query: {
    state: { status: string; data: Chain | undefined };
  }) => number | false;
  const after = (state: State | null, status = "success") =>
    every({ state: { status, data: chain(state) } });
  for (const state of ["requested", "running", "stopped"] as const)
    expect(after(state)).toBe(10_000);
  for (const state of [null, "passed", "failed", "skipped"] as const)
    expect(after(state)).toBe(false);
  expect(after("running", "error")).toBe(60_000);
});

it("reads the sources once for each answer about a run, and once when it ends", async () => {
  // The sources read for real here, and each answer differs from the last.
  await show(chain("requested"), SOURCES, (opened) => {
    opened.setQueryDefaults(sourcesQuery.queryKey, { enabled: true });
  });
  const told = async (state: State) => {
    reads = [];
    await act(async () => {
      vi.setSystemTime(Date.now() + 10_000);
      client.setQueryData(chainQuery.queryKey, chain(state));
      await Promise.resolve();
    });
    for (let turn = 0; turn < 5; turn++) await settled();
    return reads.filter((path) => path.endsWith("/catalog/sources")).length;
  };
  expect(await told("running")).toBe(1);
  expect(await told("running")).toBe(1);
  expect(await told("passed")).toBe(1);
  expect(await told("passed")).toBe(0);
});

it("asks after the run when the timeline shows a load going", async () => {
  await show(chain("passed"), {
    ...SOURCES,
    sources: SOURCES.sources.map((source) => ({
      ...source,
      freshness: {
        state: "fresh",
        last_success_at: null,
        next_due_at: null,
        loading_since: "2026-11-24T11:59:00Z",
      } as never,
    })),
  });
  expect(client.getQueryState(chainQuery.queryKey)?.isInvalidated).toBe(true);
});
