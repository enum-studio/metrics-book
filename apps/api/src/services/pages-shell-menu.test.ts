import { expect, it, vi } from "vitest";
import type { Authorizer } from "../access/authorize.js";
import {
  catalogDigest,
  type PageCatalog,
  unresolvedMenuEntries,
} from "../access/page-catalog.js";
import type { Principal } from "../access/principal.js";
import type { AuditLog } from "../audit/audit-log.js";
import { generationOf } from "./answer-version.js";
import { createPageService } from "./pages.js";

// A reader is never offered a page the api would answer "not found" for: the
// menu is computed against the pages the same catalog serves, so a menu and a
// set of pages from different builds cannot disagree in an answer.
const person = {
  kind: "person",
  id: "u1",
  roles: ["viewer"],
  attributes: {},
  via: "browser",
  client_id: null,
} satisfies Principal;

type Page = { path: string; subpages: string[] } & Record<string, unknown>;
const page = (path: string, extra: Record<string, unknown> = {}): Page => ({
  path,
  title: path,
  subtitle: "",
  tab: path.split("/").at(-1),
  kind: "dashboard",
  parameter: null,
  parent: null,
  subpages: [],
  audience: "everyone",
  sections: [],
  ...extra,
});

/** A catalog whose menu names more than its pages hold: a menu older than its pages. */
const staleMenu = (): {
  shell: {
    groups: { name: string; pages: unknown[] }[];
    guides: {
      key: string;
      title: string;
      pages: { path: string; core: boolean; feature: null }[];
    }[];
  } & Record<string, unknown>;
  pages: Page[];
  goals: unknown[];
  actions: unknown[];
} => ({
  shell: {
    groups: [
      {
        name: "Overview",
        pages: [
          "sales/overview",
          "members/base",
          { page: "members/mix", icon: "users" },
          { app: "goals" },
        ],
      },
    ],
    guides: [
      {
        key: "start",
        title: "Get started",
        pages: [
          { path: "guides/access", core: false, feature: null },
          { path: "guides/removed", core: false, feature: null },
        ],
      },
    ],
    filters: [],
    exports: [],
    csv: true,
    ui: { enabled: true, sections: { off: [] }, links: {} },
  },
  pages: [
    page("sales/overview", {
      subpages: ["sales/overview/by-country", "sales/overview/removed"],
    }),
    page("sales/overview/by-country", { parent: "sales/overview" }),
    page("guides/access", { kind: "guide" }),
  ],
  actions: [],
  goals: [],
});

function service(
  catalog: unknown,
  options: { logger?: { warn: ReturnType<typeof vi.fn> } } = {},
) {
  const audit: AuditLog = { record: () => Promise.resolve() };
  const authorizer = {
    authorize: (_who: Principal, _action: string, resources: unknown[]) =>
      Promise.resolve(resources.map(() => true)),
  } as unknown as Authorizer;
  return createPageService({
    pages: catalog as PageCatalog,
    pool: {
      query: (text: string) =>
        Promise.resolve({
          rows: text.includes("catalog_sync")
            ? []
            : [{ run_id: null, at: new Date("2026-12-09T09:00:00Z") }],
        }),
    },
    authorizer,
    catalog: { names: () => [], attributes: () => Promise.resolve({}) },
    catalogService: {},
    audit,
    ...(options.logger && { logger: options.logger }),
  } as unknown as Parameters<typeof createPageService>[0]);
}

it("leaves out every shell entry, sub page and guide the catalog holds no page for", async () => {
  const catalog = staleMenu();
  const answer = await service(catalog).getShell(person);
  const held = new Set(catalog.pages.map((each) => each.path));
  const offered = [
    ...answer.groups.flatMap((group) =>
      group.pages.flatMap((entry) => [
        ...(entry.app === undefined ? [entry.path] : []),
        ...entry.subpages.map((sub) => sub.path),
      ]),
    ),
    ...answer.guides.flatMap((section) =>
      section.pages.map((entry) => entry.path),
    ),
  ];
  expect(offered.length).toBeGreaterThan(0);
  expect(offered.filter((path) => !held.has(path))).toEqual([]);
  expect(offered).toEqual([
    "sales/overview",
    "sales/overview/by-country",
    "guides/access",
  ]);
});

it("leaves out a group whose pages are all gone, and a Goals entry alone in one, and still answers", async () => {
  const catalog = staleMenu();
  // The incident's shape: a whole family removed with its entry, the group left
  // behind naming only pages the catalog no longer holds.
  catalog.shell.groups.push({
    name: "Members",
    pages: ["members/base", { page: "members/mix", icon: "users" }],
  });
  const answer = await service(catalog).getShell(person);
  expect(answer.groups.map((group) => group.name)).toEqual(["Overview"]);
  for (const group of answer.groups)
    expect(group.pages.length).toBeGreaterThan(0);
  // The guides and the filters still answer beside it.
  expect(answer.guides.length).toBeGreaterThan(0);
  expect(answer.filters).toEqual([]);
});

it("names what it left out, once, when the service starts", () => {
  const warn = vi.fn();
  service(staleMenu(), { logger: { warn } });
  const named = warn.mock.calls.map(
    ([, detail]) => (detail as { path: string }).path,
  );
  expect(named.sort()).toEqual([
    "guides/removed",
    "members/base",
    "members/mix",
    "sales/overview/removed",
  ]);
});

it("finds nothing to name when the menu and the pages are one build", () => {
  const catalog = staleMenu();
  const [group] = catalog.shell.groups;
  const [guides] = catalog.shell.guides;
  const [parent] = catalog.pages;
  if (group === undefined || guides === undefined || parent === undefined)
    throw new Error(
      "the stale catalog has a group, a guide section and a page",
    );
  group.pages = ["sales/overview"];
  guides.pages.pop();
  parent.subpages = ["sales/overview/by-country"];
  expect(unresolvedMenuEntries(catalog as unknown as PageCatalog)).toEqual([]);
});

it("changes the cache version when a page file or shell.yml changes, and only then", async () => {
  const same = await service(staleMenu()).getCache(person);
  expect(await service(staleMenu()).getCache(person)).toEqual(same);
  const withoutPage = staleMenu();
  withoutPage.pages.splice(1, 1);
  const changed = await service(withoutPage).getCache(person);
  expect(changed.version).not.toBe(same.version);
  const withoutEntry = staleMenu();
  withoutEntry.shell.groups = [{ name: "Overview", pages: ["sales/overview"] }];
  expect((await service(withoutEntry).getCache(person)).version).not.toBe(
    same.version,
  );
});

it("changes the api generation with the pages and with nothing else", () => {
  const digest = (catalog: ReturnType<typeof staleMenu>) =>
    catalogDigest(catalog as unknown as PageCatalog);
  const generation = generationOf(digest(staleMenu()));
  expect(generationOf(digest(staleMenu()))).toBe(generation);
  const without = staleMenu();
  without.pages.splice(1, 1);
  expect(generationOf(digest(without))).not.toBe(generation);
  expect(generation).toMatch(/^[0-9a-f]{32}$/);
});
