import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it } from "vitest";
import { meQuery } from "../../api/account";
import { maskResult } from "../../shell/mask-words";
import { PolicyTagListContent } from "./list";
import { PolicyTagContent } from "./tag";
import {
  type Carrier,
  carriedBy,
  columnsByLayer,
  fieldsByDataset,
  policyTagPeopleQuery,
  type PolicyTag,
  type PolicyTags,
  type Problem,
} from "./data";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
afterEach(() => {
  document.body.replaceChildren();
});

const stamp = { git_sha: "abc1234", synced_at: "2026-10-30T10:00:00Z" };
const mart: Carrier["parent"] = {
  id: "dbt_model:dim_customers",
  kind: "dbt_model",
  layer: "mart",
  name: "dim_customers",
  label: null,
};
const column: Carrier = {
  kind: "dbt_column",
  id: "dbt_column:dim_customers.email",
  name: "email",
  label: null,
  parent: mart,
  datasets: [],
};
const raw: Carrier = {
  kind: "raw_column",
  id: "raw_column:shop.customers.email",
  name: "email",
  label: null,
  parent: {
    id: "raw_table:shop.customers",
    kind: "raw_table",
    layer: "raw",
    name: "customers",
    label: null,
  },
  datasets: [],
};
const model: Carrier["parent"] = {
  id: "model:customers",
  kind: "model",
  layer: "semantic",
  name: "customers",
  label: "Customers",
};
const field: Carrier = {
  kind: "dimension",
  id: "dimension:customers.email",
  name: "email",
  label: "Email address",
  parent: model,
  datasets: ["shop"],
};
const metric: Carrier = {
  kind: "metric",
  id: "metric:shop.reachable_customers",
  name: "reachable_customers",
  label: "Reachable customers",
  parent: {
    id: "dataset:shop",
    kind: "dataset",
    layer: "dataset",
    name: "shop",
    label: "Shop sales",
  },
  datasets: ["shop"],
};
const problem: Problem = {
  ...column,
  id: "dbt_column:dim_customers.contact",
  name: "contact",
  code: "policy_tags.lineage_untagged",
  tags: ["pii", "retired"],
  origin: "shop.customers.email",
  suggestion: "Give the column the tag pii.",
};
const summary = {
  name: "pii",
  description: "Identifies a single person.",
  mask: "sha256" as const,
  round_step: null,
  aggregates: "count_only" as const,
  masked: true,
  counts: { columns: 2, fields: 1, metrics: 1 },
  declassified_count: 1,
  problem_count: 1,
};
const tag: PolicyTag = {
  ...summary,
  applies_when: "Tag the column where the value first enters.",
  examples: ["email"],
  not_examples: ["country"],
  owner: "privacy@example.com",
  carriers: [raw, column, field, metric],
  declassified: [
    {
      ...column,
      id: "dbt_column:dim_customers.has_email",
      name: "has_email",
      reason: "Only says whether there is one.",
    },
  ],
  problems: [problem],
  readers: { roles: ["admin", "privacy"], truncated: false },
  truncated: false,
  catalog: stamp,
};

const person = (mayAdmin: boolean) => ({
  kind: "person",
  id: "reader",
  name: "Reader",
  email: "reader@example.com",
  may_admin: mayAdmin,
  access_version: "v1",
  theme: "light",
});

async function show(element: ReactElement, mayAdmin = false) {
  const client = new QueryClient({
    defaultOptions: {
      queries: { enabled: false, staleTime: Number.POSITIVE_INFINITY },
    },
  });
  client.setQueryData(meQuery.queryKey, person(mayAdmin) as never);
  client.setQueryData(policyTagPeopleQuery("pii").queryKey, {
    people: [
      {
        id: "p1",
        email: "dana@example.com",
        title: "Privacy lead",
        roles: ["privacy"],
      },
    ],
    service_accounts: [
      { name: "crm-sync", owner: "dana@example.com", roles: ["privacy"] },
    ],
    truncated: false,
  });
  const router = createRouter({
    routeTree: createRootRoute({ component: () => element }),
    history: createMemoryHistory({ initialEntries: ["/catalog/policy-tags"] }),
  });
  await act(async () => {
    createRoot(document.body.appendChild(document.createElement("div"))).render(
      <QueryClientProvider client={client}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );
    await router.load();
  });
  return document.body;
}

const hrefs = (part: Element | null) =>
  Array.from(part?.querySelectorAll("a") ?? [], (link) =>
    link.getAttribute("href"),
  );
const region = (name: string) =>
  document.querySelector(`section[aria-label="${name}"]`);

it("says each mask in words, with the step a number is rounded to", () => {
  expect(maskResult({ mask: "sha256", round_step: null })).toBe("a hash");
  expect(maskResult({ mask: "null", round_step: null })).toBe("nothing");
  expect(maskResult({ mask: "round", round_step: "1000" })).toBe(
    "the number rounded down to the nearest 1,000",
  );
});

it("counts what carries a tag, leaving out what there is none of", () => {
  expect(carriedBy({ columns: 1, fields: 0, metrics: 12 })).toBe(
    "1 column, 12 metrics",
  );
  expect(carriedBy({ columns: 0, fields: 0, metrics: 0 })).toBe("None");
});

it("groups columns by layer, marts first and raw tables last", () => {
  expect(
    columnsByLayer([raw, column]).map(({ label, tables }) => [
      label,
      tables.map(({ parent }) => parent.name),
    ]),
  ).toEqual([
    ["Marts", ["dim_customers"]],
    ["Raw tables", ["customers"]],
  ]);
});

it("lists a field under every dataset that offers it", () => {
  const shared = { ...field, datasets: ["shop", "crm"] };
  expect(
    fieldsByDataset([shared, metric]).map(({ name, metrics, models }) => [
      name,
      metrics.length,
      models.length,
    ]),
  ).toEqual([
    ["crm", 0, 1],
    ["shop", 1, 1],
  ]);
});

const list: PolicyTags = {
  policy_tags: [
    summary,
    { ...summary, name: "salary", mask: "null", masked: false },
  ],
  problems: [problem],
  truncated: false,
  catalog: stamp,
};

it("lists each tag with what the reader sees, the mask in words and its counts", async () => {
  const body = await show(<PolicyTagListContent answer={list} />);
  const rows = body.querySelectorAll('[aria-label="Policy tags"] .data-row');
  expect(rows).toHaveLength(2);
  const [pii, salary] = rows;
  expect(hrefs(pii ?? null)).toEqual(["/catalog/policy-tags/pii"]);
  expect(pii?.textContent).toContain("Identifies a single person.");
  expect(pii?.textContent).toContain("A hash");
  expect(pii?.textContent).toContain("Counts only");
  expect(pii?.textContent).toContain("2 columns, 1 field, 1 metric");
  expect(pii?.textContent).toContain("1 problem");
  expect(pii?.textContent).not.toContain("sha256");
  expect(salary?.textContent).toContain("The real value");
  expect(salary?.textContent).toContain("Nothing");
});

it("shows each problem with its suggestion, and links only the tags that have a page", async () => {
  await show(<PolicyTagListContent answer={list} />);
  const problems = region("Problems");
  expect(problems?.textContent).toContain("Locked for everyone");
  expect(problems?.textContent).toContain("Give the column the tag pii.");
  expect(hrefs(problems)).toContain("/catalog/policy-tags/pii");
  expect(hrefs(problems)).not.toContain("/catalog/policy-tags/retired");
  expect(problems?.textContent).toContain("retired");
});

it("says so when the project declares no tag", async () => {
  const body = await show(
    <PolicyTagListContent
      answer={{ ...list, policy_tags: [], problems: [] }}
    />,
  );
  expect(body.textContent).toContain("No policy tags yet");
  expect(region("Problems")).toBeNull();
});

it("opens every carrier on the page that already shows it", async () => {
  await show(<PolicyTagContent tag={tag} />);
  expect(hrefs(region("In datasets"))).toEqual([
    "/catalog/datasets/shop",
    "/catalog/metrics/shop/reachable_customers",
    "/catalog/datasets/shop?table=customers",
    "/catalog/datasets/shop?table=customers",
  ]);
  const tables = hrefs(region("In tables"));
  expect(tables).toHaveLength(4);
  expect(
    tables.every((href) => href?.startsWith("/catalog/lineage/") === true),
  ).toBe(true);
  expect(region("No longer carries it")?.textContent).toContain(
    "Only says whether there is one.",
  );
  expect(region("When to use it")?.textContent).toContain("country");
});

it("offers no way to edit a tag", async () => {
  const body = await show(<PolicyTagContent tag={tag} />);
  const buttons = [...body.querySelectorAll("button:not([data-hint])")];
  expect(buttons).toEqual([]);
  expect(body.querySelector("input, textarea, select")).toBeNull();
});

it("shows the roles to a reader, and the people only to an admin", async () => {
  const reader = (await show(<PolicyTagContent tag={tag} />)).textContent;
  expect(reader).toContain("privacy");
  expect(reader).toContain("A hash");
  expect(reader).not.toContain("dana@example.com");
  expect(reader).not.toContain("crm-sync");

  document.body.replaceChildren();
  const admin = await show(<PolicyTagContent tag={tag} />, true);
  expect(admin.textContent).toContain("dana@example.com");
  expect(admin.textContent).toContain("crm-sync");
  expect(hrefs(admin)).toContain("/admin/access");
});

it("leaves out roles, owner and people for a visitor who is not signed in", async () => {
  const body = await show(
    <PolicyTagContent tag={{ ...tag, readers: null, owner: null }} />,
  );
  expect(body.textContent).not.toContain("Roles that see the real value");
  expect(body.textContent).not.toContain("Owner");
  expect(body.textContent).toContain("You see");
});

it("says when nothing the reader can see carries the tag", async () => {
  const body = await show(
    <PolicyTagContent
      tag={{ ...tag, carriers: [], declassified: [], problems: [] }}
    />,
  );
  expect(body.textContent).toContain("Nothing you can see carries this tag.");
});
