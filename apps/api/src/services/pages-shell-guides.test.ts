import { expect, it } from "vitest";
import type { Authorizer } from "../access/authorize.js";
import type { PageCatalog } from "../access/page-catalog.js";
import type { Principal } from "../access/principal.js";
import type { AuditEvent, AuditLog } from "../audit/audit-log.js";
import { createPageService } from "./pages.js";

// The shell's Guides tree (spec 2026-12-02, R4): mb build applied hide, replaces
// and the sections; the api applies the feature rule and the reader's decisions.
const person = (roles: string[]) =>
  ({
    kind: "person",
    id: "u1",
    roles,
    attributes: {},
    via: "browser",
    client_id: null,
  }) satisfies Principal;

const guide = (
  path: string,
  title: string,
  extra: Record<string, unknown> = {},
) => ({
  path,
  title,
  subtitle: `${title}, in a line.`,
  kind: "guide",
  parameter: null,
  parent: null,
  subpages: [],
  audience: "everyone",
  sections: [],
  ...extra,
});
const entry = (path: string, core: boolean, feature: string | null = null) => ({
  path,
  core,
  feature,
});

const catalogPages = [
  guide("guides/access", "Ask for access"),
  guide("guides/finance-only", "Month end", { audience: ["finance"] }),
  guide("guides/team-book", "The finance book", { audience: ["finance"] }),
  guide("guides/our-goals", "How we read goals", {
    screens: ["/goals", "/goals/*"],
  }),
  guide("help/find-your-way", "Find your way", {
    screens: ["/"],
    reading_minutes: 2,
  }),
  guide("help/metrics-book", "Read the Metrics Book", { reading_minutes: 1 }),
  guide("help/dashboards", "Read a dashboard", { reading_minutes: 3 }),
  guide("help/goals", "Follow your goals", { screens: ["/goals"] }),
];
const tree = [
  {
    key: "start",
    title: "Get started",
    pages: [entry("guides/access", false), entry("help/find-your-way", true)],
  },
  {
    key: "book",
    title: "Metrics Book",
    pages: [entry("help/metrics-book", true, "book")],
  },
  {
    key: "read",
    title: "Read the numbers",
    pages: [entry("help/dashboards", true)],
  },
  {
    key: "plan",
    title: "Plan ahead",
    pages: [
      entry("guides/finance-only", false),
      entry("help/goals", true, "goals"),
    ],
  },
];

async function shell(
  roles: string[],
  options: {
    goals?: unknown[];
    book?: boolean | string;
    guides?: unknown;
  } = {},
) {
  const events: AuditEvent[] = [];
  const audit: AuditLog = {
    record: (event) => {
      events.push(event);
      return Promise.resolve();
    },
  };
  // Cerbos' page policy: an audience names roles; admin sees every page.
  const authorizer = {
    authorize: (
      who: Principal,
      _action: string,
      resources: {
        kind: string;
        attr: { audience?: string | string[] };
      }[],
    ) =>
      Promise.resolve(
        resources.map(
          ({ kind, attr }) =>
            kind !== "page" ||
            who.roles.includes("admin") ||
            attr.audience === "everyone" ||
            (Array.isArray(attr.audience) &&
              attr.audience.some((role) => who.roles.includes(role))),
        ),
      ),
  } as unknown as Authorizer;
  const pages = {
    shell: {
      groups:
        options.book === false
          ? [{ name: "Overview", pages: ["guides/access"] }]
          : [
              { name: "Overview", pages: ["guides/access"] },
              {
                name: "Metrics Book",
                book: true,
                pages: [
                  typeof options.book === "string"
                    ? options.book
                    : "guides/our-goals",
                ],
              },
            ],
      guides: options.guides ?? tree,
      filters: [],
      exports: [],
      csv: true,
      ui: { enabled: true, sections: { off: [] }, links: {} },
    },
    pages: catalogPages,
    actions: [],
    goals: options.goals ?? [{ year: 2026, file: "goals/2026.yml" }],
  } as unknown as PageCatalog;
  const service = createPageService({
    pages,
    pool: { query: () => Promise.reject(new Error("no query expected")) },
    authorizer,
    catalog: { names: () => [], attributes: () => Promise.resolve({}) },
    catalogService: {},
    audit,
  } as unknown as Parameters<typeof createPageService>[0]);
  return { answer: await service.getShell(person(roles)), events };
}

const paths = (answer: Awaited<ReturnType<typeof shell>>["answer"]) =>
  answer.guides.map((section) => [
    section.key,
    section.pages.map((page) => page.path),
  ]);

it("lists the sections in the build's order, the project's guides first", async () => {
  const { answer } = await shell(["finance"]);
  expect(paths(answer)).toEqual([
    ["start", ["guides/access", "help/find-your-way"]],
    ["book", ["help/metrics-book"]],
    ["read", ["help/dashboards"]],
    ["plan", ["guides/finance-only", "help/goals"]],
  ]);
  expect(answer.guides[0]).toMatchObject({ title: "Get started" });
  expect(answer.guides[0]?.pages[1]).toEqual({
    path: "help/find-your-way",
    title: "Find your way",
    subtitle: "Find your way, in a line.",
    screens: ["/"],
    reading_minutes: 2,
    core: true,
  });
  expect(answer.guides[0]?.pages[0]).toMatchObject({
    screens: [],
    reading_minutes: null,
    core: false,
  });
});

it("leaves the goals guide out when no plan is deployed, and its section when it empties", async () => {
  const { answer } = await shell(["viewer"], {
    goals: [],
    book: false,
    guides: [
      {
        key: "plan",
        title: "Plan ahead",
        pages: [entry("help/goals", true, "goals")],
      },
      {
        key: "read",
        title: "Read the numbers",
        pages: [entry("help/dashboards", true)],
      },
    ],
  });
  expect(paths(answer)).toEqual([["read", ["help/dashboards"]]]);
});

it("keeps a replacement of the goals guide only while a plan is deployed", async () => {
  const replaced = [
    {
      key: "plan",
      title: "Plan ahead",
      pages: [entry("guides/our-goals", false, "goals")],
    },
  ];
  expect(
    paths((await shell(["viewer"], { guides: replaced, book: false })).answer),
  ).toEqual([["plan", ["guides/our-goals"]]]);
  expect(
    paths(
      (await shell(["viewer"], { guides: replaced, goals: [], book: false }))
        .answer,
    ),
  ).toEqual([]);
});

it("leaves the book's guide out when the shell has no book group", async () => {
  const { answer } = await shell(["viewer"], { book: false });
  expect(answer.guides.map((section) => section.key)).not.toContain("book");
  expect((await shell(["viewer"])).answer.guides.map((s) => s.key)).toContain(
    "book",
  );
});

it("keeps the book section, with no guide, when the core guide is hidden and a book group shows", async () => {
  const { answer } = await shell(["viewer"], {
    guides: [
      {
        key: "read",
        title: "Read the numbers",
        pages: [entry("help/dashboards", true)],
      },
    ],
  });
  expect(paths(answer)).toEqual([
    ["book", []],
    ["read", ["help/dashboards"]],
  ]);
  expect(answer.guides[0]).toMatchObject({ title: "Metrics Book" });
});

it("gives a reader outside a team's book group no book section", async () => {
  const outside = await shell(["viewer"], { book: "guides/team-book" });
  expect(outside.answer.guides.map((section) => section.key)).not.toContain(
    "book",
  );
  expect(outside.answer.groups.some((group) => group.book)).toBe(false);
  const inside = await shell(["finance"], { book: "guides/team-book" });
  expect(inside.answer.guides.map((section) => section.key)).toContain("book");
});

it("answers an empty tree when the build listed no guide", async () => {
  expect(
    (await shell(["viewer"], { guides: [], book: false })).answer.guides,
  ).toEqual([]);
});

it("drops a guide whose audience excludes the reader, and a section it empties", async () => {
  const { answer } = await shell(["viewer"]);
  expect(JSON.stringify(answer.guides)).not.toContain("finance-only");
  expect(JSON.stringify(answer.guides)).not.toContain("Month end");
  const admin = await shell(["admin"]);
  expect(JSON.stringify(admin.answer.guides)).toContain("guides/finance-only");
  const only = await shell(["viewer"], {
    book: false,
    guides: [
      {
        key: "plan",
        title: "Plan ahead",
        pages: [entry("guides/finance-only", false)],
      },
    ],
  });
  expect(only.answer.guides).toEqual([]);
});

it("counts the listed guides in the audited rows", async () => {
  const { answer, events } = await shell(["viewer"]);
  const guides = answer.guides.reduce(
    (sum, section) => sum + section.pages.length,
    0,
  );
  const groupPages = answer.groups.reduce(
    (sum, group) => sum + group.pages.length,
    0,
  );
  expect(events).toHaveLength(1);
  expect(events[0]?.rows).toBe(guides + groupPages);
});

it("lists the jobs of the guides in the reader's tree only, none of a hidden or replaced one", async () => {
  const job = (title: string, anchor: string) => ({
    title,
    line: `${title}, in a line.`,
    anchor,
  });
  const withJobs = (path: string, jobs: ReturnType<typeof job>[]) => ({
    ...entry(path, true),
    jobs,
  });
  // As mb build writes it: "dashboards" hidden is not in the tree, and the
  // replaced "goals" stands as the project's page, which carries no job.
  const { answer } = await shell(["viewer"], {
    book: false,
    guides: [
      {
        key: "start",
        title: "Get started",
        pages: [withJobs("help/find-your-way", [job("Find a page", "move")])],
      },
      {
        key: "plan",
        title: "Plan ahead",
        pages: [entry("guides/our-goals", false, "goals")],
      },
      {
        key: "follow",
        title: "Keep track",
        // A core guide the reader may not open gives no job either.
        pages: [
          withJobs("guides/finance-only", [job("Close the month", "close")]),
        ],
      },
    ],
  });
  expect(answer.guide_jobs).toEqual([
    {
      title: "Find a page",
      line: "Find a page, in a line.",
      path: "help/find-your-way",
      anchor: "move",
    },
  ]);
  // The tree without them has none at all.
  expect((await shell(["viewer"], { guides: [] })).answer.guide_jobs).toEqual(
    [],
  );
});
