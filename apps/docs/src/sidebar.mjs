// The docs' sidebar, in the order of docs.secoda.co: get started by role,
// best practices, the workspace, users and access, integrations by kind, one
// page per feature, then deploying, the reference, FAQs, security and the
// project. Every page keeps the URL it had before this order; installed
// skills, DEPLOY.md and the tests link them. astro.config.mjs reads this, and
// so does /docs/llms.txt, so the index for agents follows the same order.

/** The "Using Metrics Book" pages, in each page's `order`. */
export const USE_PAGES = [
  "find-your-way",
  "your-agent",
  "ask-your-agent",
  "dashboards",
  "metrics",
  "metrics-book",
  "goals",
  "budgets",
  "notes",
  "saved",
  "questions",
  "alerts",
  "hidden-values",
  "alert-rules",
  "actions",
];

/** The sections of "Using Metrics Book", in the app's order (R1 of the guides spec). */
export const USE_SECTIONS = [
  {
    key: "start",
    label: "Get started",
    pages: ["find-your-way", "your-agent", "ask-your-agent"],
  },
  { key: "book", label: "Metrics Book", pages: ["metrics-book"] },
  {
    key: "read",
    label: "Read the numbers",
    pages: ["dashboards", "metrics", "notes", "hidden-values"],
  },
  { key: "plan", label: "Plan ahead", pages: ["goals", "budgets"] },
  {
    key: "follow",
    label: "Keep track",
    pages: ["saved", "questions", "alerts", "alert-rules", "actions"],
  },
];

export const FEATURES = [
  "access",
  "api",
  "audit-log",
  "budgets",
  "cli",
  "dashboards",
  "data-apps",
  "goals",
  "guides",
  "masking",
  "mcp",
  "metric-catalog",
  "notes",
  "syncs",
];

/** @type {import("./lib/llms").SidebarGroup[]} */
export const SIDEBAR = [
  {
    label: "Get started",
    items: [
      { label: "Overview", slug: "index" },
      "quickstart",
      "get-started/set-up",
      "get-started/agents",
      "get-started/readers",
      { label: "Start on one VM", slug: "guides/one-vm" },
    ],
  },
  {
    // The app's guides for readers (docs/specs/2026-12-02-in-app-help.md):
    // the app shows the same pages under Guides, in these sections.
    label: "Using Metrics Book",
    items: USE_SECTIONS.map((section) => ({
      label: section.label,
      items: section.pages.map((name) => `use/${name}`),
    })),
  },
  {
    label: "Concepts",
    items: [
      "concepts/how-it-works",
      "concepts/how-it-grows",
      "concepts/core-and-projects",
      "concepts/metrics",
      "concepts/report-interactions",
      "concepts/built-for-agents",
    ],
  },
  {
    label: "Best practices",
    items: [
      "guides/templates",
      "guides/conventions",
      "guides/catalog",
      "guides/operating",
      "guides/upgrading",
    ],
  },
  {
    label: "Workspace",
    items: [
      "guides/appearance",
      "guides/pages",
      "guides/notifications",
      "guides/workspace-settings",
      "guides/ask-ai",
    ],
  },
  {
    label: "Users and access",
    items: ["guides/access-policies", "guides/service-accounts"],
  },
  {
    label: "Integrations",
    items: [
      { label: "Integrations by kind", slug: "integrations" },
      "guides/connecting-mcp",
      "guides/build-your-own-frontend",
      "guides/apps-with-a-backend",
      "guides/cloud-warehouse",
      "deploy/warehouses",
      "reference/warehouse-settings",
    ],
  },
  {
    label: "Features",
    items: FEATURES.map((name) => `features/${name}`),
  },
  {
    label: "Deploy",
    items: [
      { label: "How to deploy", slug: "deploy" },
      "deploy/vm",
      "deploy/dokploy-coolify",
      "deploy/kubernetes",
    ],
  },
  {
    label: "Reference",
    items: [
      "reference/cli/commands",
      "reference/cli/output",
      "reference/cli/refusal-codes",
      "reference/cli/help-topics",
      "reference/cli/sync",
      "reference/api-and-mcp",
      "reference/api/refusal-codes",
      "reference/standards",
    ],
  },
  { label: "FAQs", items: ["faq"] },
  {
    label: "Security and policies",
    items: ["security", { label: "Security model", slug: "concepts/security" }],
  },
  {
    label: "About",
    items: [
      "why",
      "cost",
      "project/open-source",
      "project/built-on-open-source",
      "project/why-these-tools",
      "project/contributing",
      "changelog",
    ],
  },
];

/** Every page's slug, in sidebar order, nested groups flattened. */
export function sidebarSlugs() {
  /** @param {import("./lib/llms").SidebarItem[]} items @returns {string[]} */
  const flatten = (items) =>
    items.flatMap((item) =>
      typeof item === "string"
        ? [item]
        : "items" in item
          ? flatten(item.items)
          : [item.slug],
    );
  return flatten(SIDEBAR.flatMap((group) => group.items));
}
