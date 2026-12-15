import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { ApiError } from "../../api/client";
import { NoMonitoring, noMonitoring, OpsState } from "./page";
import { followEvery, setupOf } from "./setup";

// jsdom lays nothing out and loads no palette, so the chart is a stand-in.
vi.mock("../../charts/echarts", () => ({
  echarts: {
    init: () => ({ setOption() {}, resize() {}, dispose() {} }),
  },
}));
vi.mock("../../charts/theme", () => ({
  useChartTheme: () => ({ roles: {}, categorical: [], echarts: {} }),
}));
it("shows loading, empty, error and refusal states without stale children", () => {
  const render = (pending: boolean, error: Error | null, empty: boolean) =>
    renderToStaticMarkup(
      <OpsState pending={pending} error={error} empty={empty}>
        <p>stale numbers</p>
      </OpsState>,
    );
  expect(render(true, null, false)).toContain("Loading this section");
  expect(render(false, null, true)).toContain("No data yet");
  for (const status of [403, 503]) {
    const markup = render(
      false,
      new ApiError(status, "unavailable", "Operations unavailable."),
      false,
    );
    expect(markup).toContain("Operations unavailable.");
    expect(markup).not.toContain("stale numbers");
  }
  expect(render(false, null, false)).toContain("stale numbers");
});

it("puts failing checks first in amber and folds the passing ones into one line", async () => {
  const { Doctor } = await import("./doctor");
  const check = {
    code: "ops_health",
    field: "anfra",
    value: true,
    rule: "Must be healthy.",
    passed: true,
    suggestion: "mb ops doctor",
    evidence: "measured" as const,
  };
  const externalCheck = {
    ...check,
    code: "external_check",
    field: "monitoring.external_check_url",
    value: null,
    evidence: "no_evidence",
    passed: true,
  } as const;
  const budgetCheck = {
    ...externalCheck,
    code: "budget_limit",
    field: "query_p95_ms",
  };
  const markup = renderToStaticMarkup(
    <Doctor
      checks={[
        check,
        externalCheck,
        budgetCheck,
        {
          ...check,
          field: "backup",
          value: null,
          passed: false,
          evidence: "missing",
          suggestion: "mb ops backup",
        },
        {
          ...check,
          code: "transform_freshness",
          field: "transform_freshness",
          value: 55400,
          rule: "Must be <= 86400000 ms.",
          passed: false,
          evidence: "failed",
          suggestion:
            "Run a chain that loads the sources, on the current Git SHA, within 24 hours.",
        },
        {
          ...check,
          field: "crash_dumps",
          value: null,
          passed: false,
          evidence: "missing",
          suggestion:
            "Rerun `sudo /opt/metrics-book/bin/mb host-metrics install` from this core's wheel; an older collector does not report crash dump settings",
        },
        { ...check, field: "schedule.chain", value: "2026-11-02T19:33:00Z" },
      ]}
    />,
  );
  const target = document.createElement("div");
  target.innerHTML = markup;
  // What needs attention first, in amber, each with what is wrong and the fix.
  const failing = [...target.querySelectorAll(".ops-fail")];
  expect(failing.map((row) => row.getAttribute("data-check"))).toEqual([
    "backup",
    "transform_freshness",
    "crash_dumps",
  ]);
  expect(failing[0]?.textContent).toContain("No backup has been made yet.");
  expect(failing[0]?.textContent).not.toContain("missing");
  expect(failing[0]?.querySelector("code")?.textContent).toBe("mb ops backup");
  // A recent transform still fails when that run of this Git SHA failed.
  expect(failing[1]?.textContent).toContain(
    "The last transform of this Git SHA failed. Must be <= 24 h.",
  );
  expect(failing[1]?.textContent).toContain(
    "Run a chain that loads the sources, on the current Git SHA, within 24 hours.",
  );
  // Without a value the check found no fault, so the row claims none.
  expect(failing[2]?.textContent).toContain("Nothing recorded yet.");
  expect(failing[2]?.textContent).not.toContain("passwords");
  // A command inside a suggestion is code, and the sentence ends.
  expect(failing[2]?.querySelector("code")?.textContent).toBe(
    "sudo /opt/metrics-book/bin/mb host-metrics install",
  );
  expect(failing[2]?.textContent).not.toContain("`");
  expect(failing[2]?.textContent).toMatch(/crash dump settings\.$/);
  // No outside check is something never set up, not a pass and not a warning.
  expect(
    [...target.querySelectorAll(".ops-off")].map((row) =>
      row.getAttribute("data-check"),
    ),
  ).toEqual(["monitoring.external_check_url"]);
  // Only measured passes count; a quiet budget is named apart from them.
  const pass = target.querySelector("details.ops-pass");
  expect(pass?.hasAttribute("open")).toBe(false);
  expect(pass?.querySelector("summary")?.textContent).toBe(
    "2 of 7 checks pass · Query engine, Schedule chain · Nothing to measure yet: Query p95 ms",
  );
  const value = (field: string) =>
    pass?.querySelector(`[data-check="${field}"] > span`);
  expect(value("anfra")?.textContent).toBe("Healthy");
  expect(value("schedule.chain")?.textContent).toBe("2 Nov 2026, 19:33");
  expect(value("query_p95_ms")?.textContent).toBe("Nothing to measure");
  expect(value("query_p95_ms")?.classList.contains("text-ink-muted")).toBe(
    true,
  );
  expect(
    renderToStaticMarkup(
      <Doctor checks={[check, { ...check, field: "postgres" }]} />,
    ),
  ).not.toContain("ops-fail");
});

const row = (field: string, evidence: string, value: string | null = null) => ({
  code: field,
  field,
  value,
  rule: `${field} rule.`,
  passed: evidence === "measured",
  suggestion: `fix ${field}`,
  evidence: evidence as "measured",
});
const read = async (
  checks: ReturnType<typeof row>[],
  values?: Record<string, string | null>,
) => {
  const { Doctor } = await import("./doctor");
  const target = document.createElement("div");
  const setup = setupOf(
    values
      ? [
          {
            kind: "version_setup",
            name: VERSION,
            values: { ...SETUP, ...values },
          },
        ]
      : [],
  );
  target.innerHTML = renderToStaticMarkup(
    <Doctor checks={checks} gitSha={VERSION} setup={setup} />,
  );
  const rows = (tone: string) =>
    [...target.querySelectorAll(`.ops-${tone}`)].map((entry) => ({
      field: entry.getAttribute("data-check"),
      text: entry.textContent,
    }));
  return {
    fail: rows("fail"),
    busy: rows("busy"),
    off: rows("off"),
    text: target.textContent,
  };
};
const VERSION = "9d5a52f2aae6206702437d19e9bf97c4e21cc744";
const SETUP = {
  status: "running",
  job: "chain",
  run_id: "6f3c0d7e-5d1c-4a51-9a11-0c6b3f0a3d11",
  since: "2026-11-02T10:15:00Z",
  error: null,
  step: null,
  checks: "catalog,deployment,first_job,transform_freshness",
};
const ARRIVING = [
  row("catalog", "measured", "1234567890abcdef1234567890abcdef12345678"),
  row("deployment", "missing"),
  row("first_job", "missing"),
  row("transform_freshness", "missing"),
].map((check) => ({ ...check, passed: false }));
it.each([
  ["running", "chain", "The chain has been under way since 2 Nov 2026, 10:15."],
  [
    "queued",
    "catalog",
    "The catalog job has been queued since 2 Nov 2026, 10:15.",
  ],
  [
    "starting",
    null,
    "Its next job should start within 5 minutes of 2 Nov 2026, 10:15.",
  ],
])(
  "shows a version whose first job is %s as one calm row",
  async (status, job, says) => {
    const { fail, busy, text } = await read(
      [
        ...ARRIVING,
        row("restore_test", "missing"),
        row("postgres", "measured"),
      ],
      { status, job },
    );
    // A fault of its own keeps its warning beside the calm row.
    expect(fail.map((entry) => entry.field)).toEqual(["restore_test"]);
    expect(busy.map((entry) => entry.field)).toEqual(["version"]);
    expect(busy[0]?.text).toContain("A new version is being set up");
    expect(busy[0]?.text).toContain(says);
    expect(busy[0]?.text).toContain(
      "Waiting for it: catalog, deployment, first job and transform freshness.",
    );
    expect(busy[0]?.text).not.toContain("docker logs");
    // Waiting is not passing.
    expect(text).toContain("1 of 6 checks pass");
  },
);
it("turns the version's row into a warning when its job fails or none starts", async () => {
  const failed = await read(ARRIVING, {
    status: "failed",
    step: "model.shop.orders",
    error: "dbt_build_failed",
  });
  expect(failed.busy).toEqual([]);
  expect(failed.fail.map((entry) => entry.field)).toEqual(["version"]);
  expect(failed.fail[0]?.text).toContain(
    "The chain failed on 2 Nov 2026, 10:15, in model.shop.orders, with dbt_build_failed.",
  );
  expect(failed.fail[0]?.text).toContain("docker logs");
  const quiet = await read(ARRIVING, { status: "not_started", job: null });
  expect(quiet.busy).toEqual([]);
  expect(quiet.fail[0]?.text).toContain(
    "No catalog job or chain has started for it since 2 Nov 2026, 10:15.",
  );
  const long = await read(ARRIVING, { status: "overdue" });
  expect(long.busy).toEqual([]);
  expect(long.fail[0]?.text).toContain("and has not ended.");
  const lost = await read(ARRIVING, {
    status: "failed",
    error: "runner_stopped",
  });
  expect(lost.fail[0]?.text).toContain(
    "The chain that started on 2 Nov 2026, 10:15 stopped before it ended: its runner is gone.",
  );
  const stuck = await read(ARRIVING, { status: "not_started" });
  expect(stuck.fail[0]?.text).toContain("has not started.");
  // A check the api does not name, and a state this page does not know, warn.
  const own = await read(ARRIVING, { checks: "catalog,deployment" });
  expect(own.fail.map((entry) => entry.field)).toEqual([
    "first_job",
    "transform_freshness",
  ]);
  const unknown = await read(ARRIVING, { status: "paused" });
  expect(unknown.busy).toEqual([]);
  expect(unknown.fail).toHaveLength(4);
});
it("follows a version until it is set up, also from a warning", () => {
  const item = (status: string) => ({
    items: [
      { kind: "version_setup", name: VERSION, values: { ...SETUP, status } },
    ],
  });
  expect(followEvery(item("running"))).toBe(15_000);
  expect(followEvery(item("not_started"))).toBe(15_000);
  expect(followEvery({ items: [] })).toBe(false);
  expect(followEvery(undefined)).toBe(false);
});
it("tells an old load from a transform that has not finished", async () => {
  const load = async (hours: number) =>
    (
      await read([
        {
          ...row("transform_freshness", "stale"),
          value: hours * 3_600_000,
          rule: "Must be <= 86400000 ms.",
        } as unknown as ReturnType<typeof row>,
      ])
    ).fail[0]?.text;
  expect(await load(30)).toContain("The last load was 30 h ago.");
  expect(await load(1)).toContain("has not finished");
});
it("folds what monitoring never reported into one quiet row and keeps the real faults", async () => {
  const { fail, off } = await read([
    row("monitoring.images", "missing"),
    row("monitoring.job_deadlines", "missing"),
    row("host_inventory", "missing"),
    row("containers", "missing"),
    row("crash_dumps", "failed", "core_pattern=handler"),
    row("restore_test", "missing"),
    row("schedule.chain", "missing", "2026-11-02T19:33:00Z"),
    row("secret_rotation", "missing"),
    row("secret_manifest", "missing"),
    row("postgres", "measured"),
  ]);
  expect(fail.map((entry) => entry.field)).toEqual([
    "crash_dumps",
    "restore_test",
  ]);
  expect(fail[0]?.text).toContain("That memory can hold passwords.");
  expect(fail[1]?.text).toContain("nothing proves that the backups work");
  expect(off.map((entry) => entry.field)).toEqual([
    "monitoring",
    "secret_rotation",
  ]);
  // Every check the row stands for is named in it, so none goes missing.
  expect(off[0]?.text).toContain(
    "Not checked without it: job deadlines, host collector, containers and schedule chain (last run ended 2 Nov 2026, 19:33).",
  );
});
it("says in one quiet row how many secrets are missing or due, and names the checks when they pass", async () => {
  const secrets = async (
    evidence: string,
    missing: string | null,
    due: string | null,
  ) =>
    read([
      { ...row("secret_manifest", evidence, missing), passed: missing === "0" },
      { ...row("secret_rotation", evidence, due), passed: due === "0" },
    ]);
  const due = await secrets("measured", "2", "1");
  expect(due.fail).toEqual([]);
  expect(due.off).toEqual([
    {
      field: "secret_rotation",
      text: "Secrets2 required secrets are not set. 1 secret is due for rotation within 14 days, or past the date.Whoever runs the server sets and replaces them in the secrets provider.",
    },
  ]);
  const none = await secrets("missing", null, null);
  expect(none.off[0]?.text).toBe(
    "SecretsA container has not reported on its secrets yet, so nothing says which are missing or due.fix secret_manifest.",
  );
  const pass = await secrets("measured", "0", "0");
  expect([...pass.fail, ...pass.off]).toEqual([]);
  expect(pass.text).toContain(
    "2 of 2 checks pass · Required secrets, Secret rotation",
  );
});
it("warns when monitoring that was set up stops, and never hides a fault it folds around", async () => {
  const { fail, off } = await read([
    row("monitoring.images", "failed"),
    row("monitoring.job_deadlines", "failed"),
    row("host_inventory", "missing"),
    row("containers", "missing"),
    row("schedule.chain", "failed", "2026-11-02T19:33:00Z"),
  ]);
  expect(fail.map((entry) => entry.field)).toEqual([
    "monitoring",
    "schedule.chain",
  ]);
  expect(fail[0]?.text).toContain("no alert is sent");
  expect(fail[1]?.text).toContain(
    "Its last scheduled run ended on 2 Nov 2026, 19:33.",
  );
  expect(off).toEqual([]);
});
it("puts a silent host collector in one row, and a stopped container in its own", async () => {
  const silent = await read([
    row("host_inventory", "stale"),
    row("containers", "stale"),
    row("crash_dumps", "stale"),
  ]);
  expect(silent.fail.map((entry) => entry.field)).toEqual(["host_inventory"]);
  expect(silent.fail[0]?.text).toContain("containers and crash dumps");
  // Monitoring answers, so nothing at all from the collector is a warning too.
  const gone = await read([
    row("host_inventory", "missing"),
    row("containers", "missing"),
  ]);
  expect(gone.fail.map((entry) => entry.field)).toEqual(["host_inventory"]);
  expect(gone.off).toEqual([]);
  const stopped = await read([
    row("host_inventory", "measured"),
    { ...row("containers", "measured", "jobs"), passed: false },
  ]);
  expect(stopped.fail[0]?.text).toContain("Not running or not healthy: jobs.");
});

it("shows one load chart with its measure and range in the URL, now and peak, and the containers", async () => {
  const { close, openAt } = await import("../../pages/test-open");
  const { meQuery } = await import("../../shell/theme");
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  }));
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  const at = (hour: number) =>
    `2026-11-24T${String(hour).padStart(2, "0")}:00:00Z`;
  const memory = (gib: number[]) =>
    gib.map((value, index) => ({ at: at(index + 4), value: value * 2 ** 30 }));
  await openAt("/admin/ops?range=7d&measure=memory", (client) => {
    client.setQueryData(meQuery.queryKey, {
      kind: "person",
      id: "admin",
      name: "Admin",
      email: "admin@example.com",
      may_admin: true,
      access_version: "v1",
      theme: "system",
    });
    client.setQueryData(["ops", "usage", "7d"], {
      range: "7d",
      step_seconds: 3600,
      queries_step_seconds: 3600,
      data_up_to: null,
      chain_runs: [],
      cpu: [],
      memory_total_bytes: 8 * 2 ** 30,
      memory: [
        { name: "postgres", points: memory([1, 2, 1]) },
        { name: "anfra", points: memory([2, 4, 3]) },
      ],
      disk: {
        used: [],
        size_bytes: 0,
        days_left: null,
        full_on: null,
        storage: [],
      },
      queries: [],
      p95_ms: [],
      budget_p95_ms: null,
    });
    client.setQueryData(["ops", "doctor"], { items: [], checks: [] });
    client.setQueryData(["ops", "run", "last_passed"], {
      started_at: "2026-11-24T04:00:00Z",
      items: [
        {
          kind: "dbt_model",
          name: "model.shop.fct_orders",
          values: { wall_ms: 333_600 },
        },
        { kind: "load", name: "load", values: { wall_ms: 999_000 } },
      ],
    });
    client.setQueryData(["ops", "queries", "2026-11-24T04:00:00Z"], {
      hours: 2,
      items: [],
    });
  });
  const main = document.querySelector("main");
  const current = (label: string) =>
    main?.querySelector(`nav[aria-label=${label}] [aria-current=page]`)
      ?.textContent;
  expect(current("Measure")).toBe("Memory");
  expect(current("Range")).toBe("7 days");
  expect(
    [...(main?.querySelectorAll("nav[aria-label=Measure] a") ?? [])].map(
      (link) => decodeURIComponent(link.getAttribute("href") ?? ""),
    ),
  ).toEqual([
    "/admin/ops?range=7d",
    "/admin/ops?range=7d&measure=memory",
    "/admin/ops?range=7d&measure=disk",
    "/admin/ops?range=7d&measure=queries",
  ]);
  expect(main?.querySelector("[data-ops-headline]")?.textContent).toBe(
    "4 GiB of 8 GiB now (50%) · peak 75% at 24 Nov, 05:00",
  );
  expect(
    [...(main?.querySelectorAll("tbody tr") ?? [])].map((row) =>
      [...row.querySelectorAll("th, td")].map((cell) => cell.textContent),
    ),
  ).toEqual([
    ["postgres", "1 GiB (13%)", "2 GiB (25%)"],
    ["anfra", "3 GiB (38%)", "4 GiB (50%)"],
  ]);
  // The slowest steps are the latest run's, without the project's prefix.
  expect(main?.textContent).toContain("Latest run, 24 Nov 2026, 04:00");
  expect(main?.textContent).toContain("Orders");
  expect(main?.textContent).not.toContain("model.shop");
  expect(main?.textContent).toContain("5 min 34 s");
  expect(main?.textContent).toContain("Since the latest run, last 2 hours");
  // Agents find the same reads in mb ops --help; the page carries no note for them.
  expect(main?.textContent).not.toContain("Agents read the same");
  close();
  vi.unstubAllGlobals();
});

it("says in words that a stack without monitoring has no server load, with no switches", () => {
  const missing = new ApiError(
    503,
    "ops.monitoring_not_configured",
    "Server load comes from monitoring, which this stack does not run.",
  );
  expect(noMonitoring(missing)).toBe(true);
  expect(noMonitoring(new ApiError(503, "unavailable", "Retry."))).toBe(false);
  expect(noMonitoring(null)).toBe(false);
  const markup = renderToStaticMarkup(<NoMonitoring />);
  expect(markup).toContain(
    "Processor, memory and disk use come from monitoring, which this server does not run.",
  );
  expect(markup).toContain("Server load");
  expect(markup).not.toContain("Something went wrong");
  expect(markup).not.toContain("7 days");
  expect(markup).not.toContain("pipeline runs");
});

it("says what a Git SHA check found in words, with the short SHA, never the raw 40 characters", async () => {
  const { Doctor } = await import("./doctor");
  const current = "9d5a52f2aae6206702437d19e9bf97c4e21cc744";
  const older = "1234567890abcdef1234567890abcdef12345678";
  const base = {
    code: "ops_health",
    rule: "Successful current-SHA evidence is required.",
    suggestion: "mb ops doctor",
    evidence: "measured" as const,
  };
  const target = document.createElement("div");
  target.innerHTML = renderToStaticMarkup(
    <Doctor
      gitSha={current}
      checks={[
        { ...base, field: "first_job", value: current, passed: false },
        { ...base, field: "deployment", value: older, passed: false },
        {
          ...base,
          field: "catalog",
          value: null,
          passed: false,
          evidence: "missing",
        },
        { ...base, field: "queue", value: current, passed: true },
      ]}
    />,
  );
  const row = (field: string) =>
    target.querySelector(`.ops-fail[data-check="${field}"]`)?.textContent;
  expect(row("first_job")).toContain(
    "The first job for this Git SHA (9d5a52f) did not pass.",
  );
  expect(row("deployment")).toContain(
    "The last deploy ran an older Git SHA (1234567), not this one (9d5a52f).",
  );
  expect(row("catalog")).toContain(
    "No catalog sync for this Git SHA (9d5a52f) yet.",
  );
  expect(target.textContent).not.toContain(current);
  expect(target.textContent).not.toContain(older);
});
