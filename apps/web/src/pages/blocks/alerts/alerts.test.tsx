import { act } from "react";
import type { paths } from "../../../api/schema";
import { afterEach, expect, it, vi } from "vitest";
import { ApiError } from "../../../api/client";
import { meQuery } from "../../../shell/theme";
import { pageQuery } from "../../data";
import { close, csvWritten, openAt, PAGE } from "../../test-open";
import { alertsQuery } from "./data";

type Alert =
  paths["/api/v1/alerts"]["get"]["responses"][200]["content"]["application/json"]["alerts"][number];

afterEach(close);
const query = alertsQuery(["sales_down"], "person:viewer");
const answer = (
  severity: "critical" | "warning" | "info",
  triggered = true,
): Alert => ({
  rule: severity,
  severity,
  metric: { metric: "net_sales", dataset: "shop" },
  format: "#,##0.00",
  when: { change: "-10%", against: "prior_period" },
  period: { start: "2026-11-16", end: "2026-11-23" },
  groups: [
    {
      by: { country: "DK" },
      value: "900.12",
      compared: "1000",
      change: -0.09988,
      triggered,
    },
  ],
});
const show = (data?: ReturnType<typeof answer>[], error?: ApiError) =>
  openAt("/pages/sales/overview", (client) => {
    client.setQueryData(pageQuery(PAGE.path).queryKey, {
      ...PAGE,
      sections: [{ blocks: [{ alerts: { rules: ["sales_down"] } }] }],
    });
    if (data !== undefined)
      client.setQueryData(query.queryKey, { alerts: data });
    if (error !== undefined)
      client
        .getQueryCache()
        .build(client, { queryKey: query.queryKey })
        .setState({ status: "error", error });
  });

it("draws triggered alerts in severity order with metric links, groups, values, changes and periods", async () => {
  await show([
    answer("info"),
    answer("warning"),
    answer("critical"),
    answer("warning", false),
  ]);
  expect(
    [...document.querySelectorAll("[data-alert-severity]")].map((node) =>
      node.getAttribute("data-alert-severity"),
    ),
  ).toEqual(["critical", "warning", "info"]);
  expect(document.querySelectorAll("[data-alert-rule]")).toHaveLength(3);
  const block = document.querySelector("[data-block=alerts]");
  expect(block?.textContent).toContain("900.12");
  expect(block?.textContent).toContain("For information");
  expect(block?.textContent).toContain("DK");
  expect(block?.textContent).toContain("-9.99%");
  expect(block?.textContent).toContain("16 to 22 Nov 2026");
  expect(block?.querySelector("a")?.getAttribute("href")).toBe(
    "/catalog/metrics/shop/net_sales",
  );
});

it("shows a group's code by its name, and keeps the stored code in the CSV", async () => {
  const alert = answer("critical");
  await show([
    {
      ...alert,
      groups: alert.groups.map((group) => ({
        ...group,
        by: { category: "gift_card" },
      })),
    },
  ]);
  const block = document.querySelector("[data-block=alerts]");
  expect(block?.textContent).toContain("Gift Card");
  expect(await csvWritten()).toContain("Category: gift_card,900.12");
});

it("displays the exact declared bounds of an expected range", async () => {
  await show([
    {
      ...answer("warning"),
      when: { outside: "expected" },
      expected: {
        min: "-0.10000000000000000001",
        max: "3.30000000000000000001",
      },
    },
  ]);
  expect(document.querySelector("[data-alert-summary]")?.textContent).toContain(
    "outside expected range (-0.10000000000000000001 to 3.30000000000000000001)",
  );
});

it("does not display the previous person's cached alerts after the viewer changes", async () => {
  const { client } = await show([answer("critical")]);
  expect(document.querySelector('[data-alert-rule="critical"]')).not.toBeNull();
  const viewer = client.getQueryData(meQuery.queryKey);
  if (viewer === undefined) throw new Error("The test needs a viewer");
  act(() => {
    client.setQueryData(meQuery.queryKey, { ...viewer, id: "next-person" });
  });
  await vi.waitFor(() => {
    expect(document.querySelector('[data-alert-rule="critical"]')).toBeNull();
  });
});

it("unmounts the previous viewer's custom alert frame on an identity change", async () => {
  const { client } = await openAt("/pages/sales/overview", (cache) => {
    cache.setQueryData(pageQuery(PAGE.path).queryKey, {
      ...PAGE,
      sections: [
        {
          blocks: [
            {
              alerts: {
                rules: ["sales_down"],
                draw: "custom_alert",
                code: { text: "document.body.textContent = 'Private alerts';" },
              },
            },
          ],
        },
      ],
    });
  });
  // The custom drawing's code loads on demand (#345) before it asks for data.
  await expect
    .poll(
      () =>
        client.getQueryCache().findAll({ queryKey: ["pages", "custom-data"] })
          .length,
    )
    .toBeGreaterThan(0);
  const scoped = client
    .getQueryCache()
    .findAll({ queryKey: ["pages", "custom-data"] });
  expect(scoped).toHaveLength(1);
  const previous = scoped[0];
  if (previous === undefined) throw new Error("No alert frame query");
  act(() => {
    client.setQueryData(previous.queryKey, {
      datasets: {},
      data: { alerts: [answer("critical")] },
    });
  });
  await vi.waitFor(() => {
    expect(document.querySelector("[data-block=alerts] iframe")).not.toBeNull();
  });
  const viewer = client.getQueryData(meQuery.queryKey);
  if (viewer === undefined) throw new Error("The test needs a viewer");
  act(() => {
    client.setQueryData(meQuery.queryKey, { ...viewer, id: "next-person" });
  });
  await vi.waitFor(() => {
    expect(document.querySelector("[data-block=alerts] iframe")).toBeNull();
  });
  expect(client.getQueryData(previous.queryKey)).toBeDefined();
});

it("omits signed-in alerts and draw overrides from the anonymous Page", async () => {
  const { client } = await openAt("/pages/sales/overview", (cache) => {
    cache.setQueryData(meQuery.queryKey, {
      kind: "anonymous",
      id: "anonymous",
      name: "Demo",
      email: "",
      may_admin: false,
      access_version: "v1",
      theme: "system",
    });
    cache.setQueryData(pageQuery(PAGE.path).queryKey, {
      ...PAGE,
      sections: [
        {
          title: "Private alerts",
          blocks: [{ alerts: { rules: ["sales_down"] } }],
        },
        {
          title: "Public overview",
          blocks: [
            { alerts: { rules: ["sales_down"], draw: "custom_alert" } },
            { prose: { text: "Overview notes" } },
          ],
        },
      ],
    });
    cache.setQueryData(query.queryKey, { alerts: [answer("critical")] });
  });
  // The Markdown renderer loads on demand (#345): wait for the prose to draw.
  await expect
    .poll(() => document.querySelector("[data-block=prose] [data-loading]"))
    .toBeNull();

  expect(document.body.textContent).toContain("Public overview");
  expect(document.body.textContent).toContain("Overview notes");
  expect(document.body.textContent).not.toContain("Private alerts");
  expect(document.querySelector("[data-block=alerts]")).toBeNull();
  expect(
    client
      .getQueryCache()
      .find({ queryKey: query.queryKey })
      ?.getObserversCount(),
  ).toBe(0);
  expect(
    client.getQueryCache().findAll({ queryKey: ["pages", "custom-data"] }),
  ).toEqual([]);
});

it("shows a quiet empty state", async () => {
  await show([answer("warning", false)]);
  expect(
    document.querySelector("[data-block=alerts] [data-empty-state]"),
  ).not.toBeNull();
});
it("shows loading", async () => {
  await show();
  expect(
    document.querySelector("[data-block=alerts] [data-loading]"),
  ).not.toBeNull();
});
it.each([403, 500])("shows refusal or failure for %s", async (status) => {
  await show(
    undefined,
    new ApiError(status, "failed", "Cannot evaluate alerts"),
  );
  expect(
    document.querySelector(status === 403 ? "[data-refusal]" : "[role=alert]"),
  ).not.toBeNull();
});

it("shows a group missing this period without treating it as triggered", async () => {
  const alert = answer("warning", false);
  alert.groups[0] = {
    by: { channel: "affiliate" },
    value: null,
    compared: "1000",
    change: null,
    triggered: false,
  };
  await show([alert]);
  const block = document.querySelector("[data-block=alerts]");
  expect(block?.textContent).toContain("Affiliate");
  expect(block?.textContent).toContain("Alert rules with no value this period");
  expect(block?.textContent).not.toContain("-100");
  expect(block?.querySelector("[data-alert-severity]")).toBeNull();
  expect(
    block?.querySelector("[data-alert-missing] li")?.className,
  ).not.toMatch(/border/);
  expect(block?.querySelector("[data-alert-missing]")?.textContent).toContain(
    "Affiliate",
  );
});

it("lists missing groups neutrally after triggered severity sections", async () => {
  const missing = answer("critical", false);
  missing.groups[0] = {
    by: { channel: "affiliate" },
    value: null,
    compared: "1000",
    change: null,
    triggered: false,
  };
  await show([missing, answer("warning")]);
  const block = document.querySelector("[data-block=alerts]");
  expect(
    [...document.querySelectorAll("[data-alert-severity]")].map((node) =>
      node.getAttribute("data-alert-severity"),
    ),
  ).toEqual(["warning"]);
  const neutral = block?.querySelector("[data-alert-missing]");
  expect(neutral?.textContent).toContain(
    "Alert rules with no value this period",
  );
  expect(neutral?.textContent).toContain("Affiliate");
  expect(neutral?.textContent).not.toContain("Critical");
  expect(neutral?.className).not.toMatch(/worse|warning|critical/);
  expect(neutral?.parentElement?.lastElementChild).toBe(neutral);
});
it.each([
  ["0.0%", "0.125", { below: 0.15 }, "12.5%", "below 15.0%"],
  ["[$€]#,##0", "6000.12", { above: 5000 }, "€6,000", "above €5,000"],
  [
    "[$€]#,##0",
    "80",
    { above: 50, at_most: 100 },
    "€80",
    "above €50 and at most €100",
  ],
  [
    "0.0%",
    "0.125",
    { below: 0.15, at_least: 0.1 },
    "12.5%",
    "below 15.0% and at least 10.0%",
  ],
] as const)(
  "formats the value using %s and states the exact threshold",
  async (format, value, when, formatted, condition) => {
    const alert = { ...answer("warning"), format, when };
    alert.groups[0] = {
      by: {},
      value,
      compared: null,
      change: null,
      triggered: true,
    };
    await show([alert]);
    const block = document.querySelector("[data-block=alerts]");
    expect(block?.querySelector("[data-alert-value]")?.textContent).toBe(
      formatted,
    );
    expect(block?.textContent).toContain(condition);
  },
);
it.each([
  ["-10%", "prior_period", "falls 10% vs prior period"],
  ["+5%", "prior_year", "rises 5% vs prior year"],
  ["±2.5%", "prior_period", "changes 2.5% either way vs prior period"],
] as const)(
  "states the %s condition in words",
  async (change, against, condition) => {
    await show([{ ...answer("warning"), when: { change, against } }]);
    expect(
      document.querySelector("[data-block=alerts]")?.textContent,
    ).toContain(condition);
  },
);

it("states a fractional threshold exactly even when the metric rounds", async () => {
  await show([
    { ...answer("warning"), format: "[$€]#,##0", when: { above: 4999.6 } },
  ]);
  expect(document.querySelector("[data-block=alerts]")?.textContent).toContain(
    "above €4,999.6",
  );
});

it("shows a configuration failure when the block declares no rules", async () => {
  await openAt("/pages/sales/overview", (client) => {
    client.setQueryData(pageQuery(PAGE.path).queryKey, {
      ...PAGE,
      sections: [{ blocks: [{ alerts: {} }] }],
    });
  });
  const block = document.querySelector("[data-block=alerts]");
  expect(block?.querySelector("[role=alert]")?.textContent).toContain(
    "Declare at least one alert rule",
  );
  expect(block?.querySelector("[data-empty-state]")).toBeNull();
});

it("labels a monthly alert with its calendar month", async () => {
  await show([
    { ...answer("info"), period: { start: "2026-10-01", end: "2026-11-01" } },
  ]);
  expect(document.querySelector("[data-block=alerts]")?.textContent).toContain(
    "October 2026",
  );
});

it("keeps the value, whole-currency threshold and calendar period in one summary", async () => {
  const alert = {
    ...answer("info"),
    format: "[$€]#,##0.00",
    when: { above: 0 },
    period: { start: "2026-10-01", end: "2026-11-01" },
  };
  alert.groups = [
    {
      by: {},
      value: "26596.36",
      compared: null,
      change: null,
      triggered: true,
    },
  ];
  await show([alert]);
  const item = document.querySelector('[data-alert-rule="info"]');
  const summary = item?.querySelector("p");
  expect(summary?.textContent).toBe("€26,596.36, above €0 · October 2026");
  expect(item?.querySelectorAll("p")).toHaveLength(1);
});
