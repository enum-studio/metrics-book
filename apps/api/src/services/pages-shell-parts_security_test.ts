import { expect, it } from "vitest";
import type { Authorizer } from "../access/authorize.js";
import { type PageCatalog, shellParts } from "../access/page-catalog.js";
import type { Principal } from "../access/principal.js";
import type { AuditLog } from "../audit/audit-log.js";
import { createPageService } from "./pages.js";

/** shell.yml `parts` in the web shell's answer: a screen the person may not
 * open is never named. */

const person = {
  kind: "person",
  id: "u1",
  roles: ["viewer"],
  attributes: {},
  via: "browser",
  connection: { kind: "session" },
  client_id: null,
} as unknown as Principal;

const page = (path: string, parent: string | null = null) => ({
  path,
  title: path,
  kind: "dashboard",
  parameter: null,
  parent,
  subpages: [],
  audience: "everyone",
  sections: [],
});

const planning = {
  name: "planning",
  label: "Planning",
  owner: "owner@example.com",
  contract: "trial-1",
  origin: "https://planning.example.com",
  permissions: {
    see: { label: "See targets", roles: ["viewer"] },
    edit: { label: "Change targets", roles: ["planner"] },
  },
  screens: {
    targets: { label: "Targets", path: "/targets", permission: "see" },
    drafts: { label: "Drafts", path: "/drafts", permission: "edit" },
  },
};

type Options = {
  parts?: unknown;
  off?: string[];
  /** Page paths and app resources Cerbos refuses. */
  refused?: string[];
  actions?: {
    name: string;
    roles: string[];
    target: object;
    fields: object[];
  }[];
  /** Whether the person has sent something before; asking is a failure without it. */
  sent?: boolean;
};

function service({
  parts,
  off = [],
  refused = [],
  actions = [],
  sent,
}: Options = {}) {
  const asked: string[][] = [];
  const authorizer = {
    authorize: (
      _who: Principal,
      _action: unknown,
      resources: { kind: string; id: string }[],
    ) => {
      asked.push(resources.map((resource) => resource.id));
      return Promise.resolve(
        resources.map((resource) => !refused.includes(resource.id)),
      );
    },
  } as unknown as Authorizer;
  const audit: AuditLog = { record: () => Promise.resolve() };
  const pages = {
    shell: {
      groups: [{ name: "Sales", pages: ["overview"] }],
      filters: [],
      exports: [],
      csv: true,
      ui: { enabled: true, sections: { off }, links: {} },
      ...(parts !== undefined && { parts: shellParts.parse(parts) }),
    },
    // Neither `front` nor `front/detail` is in a group.
    pages: [
      page("overview"),
      { ...page("front"), subpages: ["front/detail"] },
      page("front/detail", "front"),
      {
        ...page("partners/[partner]"),
        parameter: { name: "partner", entity: "shop.partner" },
      },
    ],
    apps: [planning],
    actions,
    record_types: [],
  } as unknown as PageCatalog;
  const pageService = createPageService({
    pages,
    pool: {
      query: (sql: string) =>
        // The one question a person with an app asks besides: is it paused.
        sql.includes(" from paused ")
          ? Promise.resolve({ rows: [] })
          : sent === undefined
            ? Promise.reject(new Error("no query expected"))
            : Promise.resolve({ rows: [{ sent }] }),
    },
    authorizer,
    catalog: {
      names: () => ["sales"],
      attributes: () => Promise.resolve({}),
    },
    catalogService: {},
    audit,
  } as unknown as Parameters<typeof createPageService>[0]);
  return { pageService, asked };
}

const read = async (options: Options = {}, who: Principal = person) =>
  service(options).pageService.getWebShell(who);

const screens = {
  home: { page: "front" },
  goals: { app: "planning", screen: "targets" },
};
const targets = {
  app: "planning",
  screen: "targets",
  path: "/targets",
  label: "Targets",
};

it("answers a project without parts byte for byte as before, asking no more", async () => {
  const without = service();
  const answer = await without.pageService.getWebShell(person);
  expect(answer).not.toHaveProperty("parts");

  const empty = service({ parts: {} });
  expect(JSON.stringify(await empty.pageService.getWebShell(person))).toBe(
    JSON.stringify(answer),
  );
  expect(empty.asked).toEqual(without.asked);
});

it("carries the navigation and the screens the person may open", async () => {
  const nav = { template: "none", hide: ["resources"], order: [] };
  const answer = await read({ parts: { nav, screens } });

  expect(answer.parts).toEqual({
    nav,
    screens: { home: { page: "front" }, goals: targets },
  });
});

it("carries an own navigation script as the catalog holds it", async () => {
  const nav = {
    template: "shell/tabs.js",
    place: "top",
    size: 64,
    hide: [],
    order: [],
    code: { text: "mb.onNav(() => {});", sha256: "a".repeat(64) },
  };

  const answer = await read({ parts: { nav } });

  expect(answer.parts).toEqual({ nav });
});

it.each([
  ["a path outside shell/", { template: "shell/../stack.js" }],
  ["a script with no code", { code: undefined }],
  [
    "text over the limit",
    { code: { text: "é".repeat(131_073), sha256: "a".repeat(64) } },
  ],
  ["a size nothing draws", { size: 4000 }],
])("refuses a catalog with %s", (_what, changed) => {
  const nav = {
    template: "shell/tabs.js",
    place: "side",
    size: 256,
    hide: [],
    order: [],
    code: { text: "", sha256: "a".repeat(64) },
    ...changed,
  };

  expect(shellParts.safeParse({ nav }).success).toBe(false);
});

it("decides a front screen's page with the others, in no group too", async () => {
  const { pageService, asked } = service({ parts: { screens } });
  const without = service();
  await pageService.getWebShell(person);
  await without.pageService.getWebShell(person);

  expect(asked.flat()).toContain("page:front");
  expect(asked).toHaveLength(without.asked.length);
});

it.each([["page:front"], ["page:front/detail"]])(
  "leaves %s out, unnamed, when Cerbos refuses the page or its parent",
  async (refusedPage) => {
    const path = "front/detail";
    const answer = await read({
      parts: { screens: { home: { page: path } } },
      refused: [refusedPage],
    });

    expect(answer).not.toHaveProperty("parts");
    expect(JSON.stringify(answer)).not.toContain("front");
  },
);

it("takes no page for one entity as a front screen", async () => {
  const answer = await read({
    parts: { screens: { home: { page: "partners/[partner]" } } },
  });

  expect(answer).not.toHaveProperty("parts");
});

it.each([
  ["the permission is not held", "planning.see"],
  ["the app is not opened", "planning"],
])("leaves an app's screen out when %s", async (_why, refusedId) => {
  const answer = await read({
    parts: { screens: { goals: screens.goals } },
    refused: [refusedId],
  });

  expect(answer).not.toHaveProperty("parts");
});

it.each([
  ["an assistant or the CLI", { via: "mcp" }],
  ["an administrator viewing as someone", { impersonation: { by: "u2" } }],
])(
  "names no app's screen to %s, and keeps the page's",
  async (_who, changed) => {
    const answer = await read({ parts: { screens } }, {
      ...person,
      ...changed,
    } as unknown as Principal);

    expect(answer.parts).toEqual({ screens: { home: { page: "front" } } });
    expect(JSON.stringify(answer)).not.toContain("planning");
  },
);

it("serves no front screen of a section that is off, nor one it needs", async () => {
  const parts = { screens };

  expect((await read({ parts, off: ["home"] })).parts).toEqual({
    screens: { goals: targets },
  });
  expect((await read({ parts, off: ["pages", "apps"] })).parts).toBeUndefined();
});

it("says that a person has a list of what they sent where they may send or have sent", async () => {
  const note = {
    name: "note",
    roles: ["viewer"],
    target: { records: "note" },
    fields: [],
  };
  const task = {
    name: "task",
    roles: ["viewer"],
    target: { connection: "crm", operation: "create_task" },
    fields: [],
  };
  const has = async (options: Options, who?: Principal) =>
    (await read(options, who)).sends === true;
  // They may run it: nothing more is asked.
  expect(await has({ actions: [note, task] })).toBe(true);
  expect(await has({ actions: [task], refused: ["task"], sent: true })).toBe(
    true,
  );
  expect(await has({ actions: [task], refused: ["task"], sent: false })).toBe(
    false,
  );
  // An action that only records sends nothing.
  expect(await has({ actions: [note], sent: false })).toBe(false);
  // A project without actions has no entry, and asks nothing.
  expect(await has({})).toBe(false);
  const account = {
    ...person,
    kind: "service_account",
  } as unknown as Principal;
  expect(await has({ actions: [task] }, account)).toBe(false);
  // The list is refused while viewing as them, and says nothing of their sends.
  const viewed = {
    ...person,
    impersonation: { by: "u2" },
  } as unknown as Principal;
  expect(await has({ actions: [task], sent: true }, viewed)).toBe(false);

  // Whoever reads everyone's has the list once an action sends. Asking the
  // database fails here: neither a right to run it nor a send of theirs is needed.
  const admin: Principal = { ...person, roles: ["admin"] };
  const both = async (options: Options, who: Principal = admin) => {
    const shell = await read(options, who);
    return [shell.sends === true, shell.sends_everyone === true];
  };
  const watched = { actions: [task], refused: ["task"] };
  expect(await both(watched)).toEqual([true, true]);
  // With Cerbos' no to the audit log they are as anybody else.
  const denied = { actions: [task], refused: ["task", "action_send"] };
  expect(await both({ ...denied, sent: false })).toEqual([false, false]);
  expect(await both({ actions: [task], refused: ["action_send"] })).toEqual([
    true,
    false,
  ]);
  // No action sends, so there is nothing to watch.
  expect(await both({ actions: [note], sent: false })).toEqual([false, false]);
  expect(await both({ ...watched, sent: false }, person)).toEqual([
    false,
    false,
  ]);
  for (const who of [
    { ...viewed, roles: ["admin"] },
    { ...account, roles: ["admin"] },
  ])
    expect(await both(watched, who)).toEqual([false, false]);
  // Another client's token is not the person's own session.
  const client = {
    ...admin,
    client_id: "a-connector",
    connection: { kind: "oauth" },
  } as unknown as Principal;
  expect(await both({ ...watched, sent: false }, client)).toEqual([
    false,
    false,
  ]);
});

it("leaves parts out of the shell that is not the web app's", async () => {
  const { pageService } = service({ parts: { screens } });

  expect(await pageService.getShell(person)).not.toHaveProperty("parts");
});

it("reads parts only as mb build writes them", () => {
  expect(() =>
    shellParts.parse({ home: { screen: { page: "front" } } }),
  ).toThrow();
  expect(() =>
    shellParts.parse({ screens: { search: { page: "front" } } }),
  ).toThrow();
});
