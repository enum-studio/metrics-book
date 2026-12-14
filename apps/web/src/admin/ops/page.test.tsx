import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { ApiError } from "../../api/client";
import { NoMonitoring, noMonitoring, OpsState } from "./page";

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
  // Failing checks first, in amber, each with its value, rule and fix.
  const failing = [...target.querySelectorAll(".ops-fail")];
  expect(failing.map((row) => row.getAttribute("data-check"))).toEqual([
    "backup",
    "transform_freshness",
    "crash_dumps",
  ]);
  // Nothing recorded is said in words, not as the evidence code.
  expect(failing[0]?.textContent).toContain(
    "Backup: nothing recorded yet. Must be healthy.",
  );
  expect(failing[0]?.textContent).not.toContain("missing");
  expect(failing[0]?.querySelector("code")?.textContent).toBe("mb ops backup");
  // A recent transform still fails when that run of this Git SHA failed.
  expect(failing[1]?.textContent).toContain(
    "Transform freshness fails: the last transform of this Git SHA failed. Must be <= 24 h.",
  );
  expect(failing[1]?.textContent).toContain(
    "Run a chain that loads the sources, on the current Git SHA, within 24 hours.",
  );
  // A command inside a suggestion is code, and the sentence ends.
  expect(failing[2]?.querySelector("code")?.textContent).toBe(
    "sudo /opt/metrics-book/bin/mb host-metrics install",
  );
  expect(failing[2]?.textContent).not.toContain("`");
  expect(failing[2]?.textContent).toMatch(/crash dump settings\.$/);
  // The passing ones are one line, folded open to each rule and value.
  const pass = target.querySelector("details.ops-pass");
  expect(pass?.hasAttribute("open")).toBe(false);
  expect(pass?.querySelector("summary")?.textContent).toBe(
    "4 of 7 pass · Anfra, Monitoring external check URL, Query p95 ms, Schedule chain",
  );
  const value = (field: string) =>
    pass?.querySelector(`[data-check="${field}"] > span`);
  expect(value("anfra")?.textContent).toBe("Healthy");
  expect(value("schedule.chain")?.textContent).toBe("2 Nov 2026, 19:33");
  expect(value("monitoring.external_check_url")?.textContent).toBe(
    "No external check",
  );
  expect(value("query_p95_ms")?.textContent).toBe("No evidence");
  expect(value("query_p95_ms")?.classList.contains("text-ink-muted")).toBe(
    true,
  );
  expect(
    renderToStaticMarkup(
      <Doctor checks={[check, { ...check, field: "postgres" }]} />,
    ),
  ).not.toContain("ops-fail");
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
    client.setQueryData(["ops", "doctor"], { checks: [] });
    client.setQueryData(["ops", "top"], { items: [] });
    client.setQueryData(["ops", "queries"], { items: [], window: {} });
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
    "Server load comes from monitoring, which this stack does not run.",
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
    target.querySelector(`.ops-fail[data-check="${field}"] p`)?.textContent;
  expect(row("first_job")).toContain(
    "First job fails: the first job for this Git SHA (9d5a52f) did not pass.",
  );
  expect(row("deployment")).toContain(
    "Deployment fails: the last deploy ran an older Git SHA (1234567), not this one (9d5a52f).",
  );
  expect(row("catalog")).toContain(
    "Catalog fails: no catalog sync for this Git SHA (9d5a52f) yet.",
  );
  expect(target.textContent).not.toContain(current);
  expect(target.textContent).not.toContain(older);
});
