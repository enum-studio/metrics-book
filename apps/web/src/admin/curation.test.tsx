import type { QueryClient } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vitest";
import { shellQuery } from "../pages/data";
import { close, openAt, SHELL } from "../pages/test-open";
import { ownHomeQuery, teamsQuery } from "../api/curation";
import { alertEditorsQuery } from "./alert-editor-data";
import { act } from "react";
import { reportsQuery } from "../reports/data";
import { peopleQuery } from "./data";
import { api, ApiError } from "../api/client";
import { treeQuery } from "../api/catalog";
afterEach(close);
it.each(["empty", "loading", "error", "refusal", "ready"])(
  "shows alert editors %s while preserving Teams",
  async (state) => {
    vi.spyOn(window, "scrollTo").mockImplementation(() => undefined);
    await openAt("/admin/curation", (client) => {
      client.setQueryData(teamsQuery.queryKey, [
        {
          role: "finance",
          heading: null,
          revision: "1",
          items: [],
          item_count: 0,
          declared: true,
        },
      ]);
      if (state === "ready" || state === "empty")
        client.setQueryData(alertEditorsQuery.queryKey, {
          teams: [
            {
              role: "finance",
              revision: "0",
              member_count: 12,
              declared: true,
              team_alert_count: 2,
              editors:
                state === "empty"
                  ? []
                  : [{ id: "ana", name: "Ana", email: "ana@example.test" }],
            },
          ],
        });
      if (state === "error" || state === "refusal")
        client
          .getQueryCache()
          .build(client, { queryKey: alertEditorsQuery.queryKey })
          .setState({
            status: "error",
            error:
              state === "refusal"
                ? new ApiError(
                    403,
                    "access.scope_required",
                    "Sign in with access write",
                    undefined,
                    undefined,
                    {
                      field: null,
                      value: null,
                      rule: null,
                      suggestion: "Ask an admin",
                    },
                  )
                : new Error("Offline"),
          });
    });
    expect(document.querySelector('table[aria-label="Teams"]')).not.toBeNull();
    expect(document.querySelector("main")?.textContent).toContain(
      "Alert editors",
    );
    const main = document.querySelector("main");
    if (state === "empty") expect(main?.textContent).toContain("None yet");
    // The columns say "Not available" only after the read failed.
    const table = main?.querySelector('table[aria-label="Teams"]');
    expect(table?.textContent.includes("Not available")).toBe(
      state === "error" || state === "refusal",
    );
    if (state === "loading")
      expect(main?.querySelector("[data-loading]")).not.toBeNull();
    if (state === "error")
      expect(main?.textContent).toContain("Something went wrong");
    if (state === "refusal")
      expect(main?.textContent).toContain("Ask an admin");
    if (state === "ready") expect(main?.textContent).toContain("Ana");
  },
);

const EDITORS = {
  teams: [
    {
      role: "finance",
      revision: "4",
      member_count: 1,
      declared: true,
      team_alert_count: 0,
      editors: [{ id: "ana", name: "Ana", email: "ana@example.test" }],
    },
  ],
};
async function openTeam(state: string, labelsFail = false) {
  return openAt("/admin/curation?team=finance", (client) => {
    if (labelsFail)
      client
        .getQueryCache()
        .build(client, { queryKey: treeQuery.queryKey })
        .setState({
          status: "error",
          error: new ApiError(503, "catalog.unavailable", "unavailable"),
        });
    const home = {
      role: "finance",
      heading: null,
      revision: "1",
      items: [],
      item_count: 0,
      declared: true,
    };
    client.setQueryData(teamsQuery.queryKey, [home]);
    client.setQueryData(["curation", "team", "finance"], { sections: [home] });
    client.setQueryData(reportsQuery.queryKey, []);
    if (state !== "loading")
      client.setQueryData(alertEditorsQuery.queryKey, EDITORS);
    client.setQueryData(peopleQuery.queryKey, { people: [], complete: true });
    if (state === "error" || state === "refusal")
      client
        .getQueryCache()
        .build(client, { queryKey: alertEditorsQuery.queryKey })
        .setState({
          status: "error",
          error:
            state === "refusal"
              ? new ApiError(
                  403,
                  "access.scope_required",
                  "Write scope required",
                  undefined,
                  undefined,
                  {
                    field: null,
                    value: null,
                    rule: null,
                    suggestion: "Sign in again",
                  },
                )
              : new Error("Offline"),
        });
  });
}
it.each(["empty", "loading", "error", "refusal"])(
  "shows the team editor section's %s state",
  async (state) => {
    await openTeam(state);
    const section = document.querySelector(
      'section[aria-label="Alert editors"]',
    );
    expect(section?.textContent).toContain(
      "Admins are not editors unless they add themselves.",
    );
    if (state === "empty")
      expect(section?.textContent).toContain("No team members");
    if (state === "loading")
      expect(section?.textContent).toContain("Loading alert editors");
    if (state === "error")
      expect(section?.textContent).toContain("Something went wrong");
    if (state === "refusal")
      expect(section?.textContent).toContain("Sign in again");
  },
);
it("replaces the editor set with its current revision", async () => {
  const { client } = await openTeam("ready");
  await act(async () => {
    client.setQueryData(peopleQuery.queryKey, {
      complete: true,
      people: [
        {
          id: "ana",
          email: "ana@example.test",
          roles: ["finance"],
          assignments: [],
          access_now: "allow",
          decision: "allow",
          last_sign_in: null,
          rule_matches: [],
          rules: [],
          suspended: false,
          impersonate: "allowed",
          title: null,
          verified: true,
        },
      ],
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  const requests: Request[] = [];
  const middleware = {
    onRequest: ({ request }: { request: Request }) => {
      requests.push(request);
      return Response.json({
        applied: true,
        actor: "admin",
        revision: "5",
        diff: {
          before: { role: "finance", revision: "4", people: ["ana"] },
          after: { role: "finance", revision: "5", people: ["ana"] },
        },
      });
    },
  };
  api.use(middleware);
  expect(
    document.querySelector('section[aria-label="Alert editors"] form'),
  ).not.toBeNull();
  await act(async () => {
    document
      .querySelector<HTMLFormElement>(
        'section[aria-label="Alert editors"] form',
      )
      ?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  api.eject(middleware);
  const request = requests[0];
  if (!request) throw new Error("Missing editor replacement");
  expect(new URL(request.url).pathname).toBe("/api/v1/curation/alert-editors");
  expect(await request.json()).toEqual({
    role: "finance",
    revision: "4",
    people: ["ana@example.test"],
  });
  expect(
    document.querySelector('section[aria-label="Alert editors"]')?.textContent,
  ).toContain("Saved alert editors for Finance.");
});

// A named type: semgrep cannot parse typeof import() as a type argument.
type Client = typeof import("../api/client");
vi.mock("../api/client", async (original) => {
  const module = await original<Client>();
  return {
    ...module,
    api: module.createApi({
      baseUrl: "http://api.test",
      fetch: (request) => globalThis.fetch(request),
    }),
  };
});

it("names the team in the heading and the breadcrumb", async () => {
  await openTeam("ready");
  const main = document.querySelector("main");
  expect(main?.querySelector("h1")?.textContent).toBe("Finance");
  expect(
    Array.from(
      main?.querySelectorAll('nav[aria-label="Breadcrumb"] a') ?? [],
    ).map((link) => link.textContent),
  ).toEqual(["Access", "Teams", "Finance"]);
});
it("says the home curation failed in its own words, apart from the alert editors", async () => {
  await openTeam("ready", true);
  const main = document.querySelector("main");
  expect(main?.textContent).toContain("Home page could not load");
  expect(main?.textContent).toContain("separate from the alert editors");
  expect(main?.textContent).not.toContain("Something went wrong");
  expect(
    document.querySelector('section[aria-label="Alert editors"] form'),
  ).not.toBeNull();
});
it("adds and removes alert editors as chips, then saves the replacement with its revision", async () => {
  const { client } = await openTeam("ready");
  await act(async () => {
    client.setQueryData(peopleQuery.queryKey, {
      complete: true,
      people: [
        {
          id: "ana",
          email: "ana@example.test",
          roles: ["finance"],
          assignments: [],
          access_now: "allow",
          decision: "allow",
          last_sign_in: null,
          rule_matches: [],
          rules: [],
          suspended: false,
          impersonate: "allowed",
          title: null,
          verified: true,
        },
        {
          id: "bo",
          email: "bo@example.test",
          roles: ["finance"],
          assignments: [],
          access_now: "allow",
          decision: "allow",
          last_sign_in: null,
          rule_matches: [],
          rules: [],
          suspended: false,
          impersonate: "allowed",
          title: null,
          verified: true,
        },
      ],
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  const section = () =>
    document.querySelector('section[aria-label="Alert editors"]');
  const chips = () =>
    Array.from(section()?.querySelectorAll("ul button") ?? []).map((chip) =>
      chip.getAttribute("aria-label"),
    );
  expect(chips()).toEqual(["Remove ana@example.test"]);
  expect(section()?.querySelector("select")).toBeNull();
  const add = section()?.querySelector<HTMLButtonElement>(
    "button[aria-haspopup]",
  );
  if (!add) throw new Error("Missing add button");
  expect(add.textContent).toBe("Add an editor");
  expect(section()?.querySelector("datalist")).toBeNull();
  act(() => {
    add.click();
  });
  const rows = () =>
    Array.from(document.body.querySelectorAll<HTMLButtonElement>(".opt-row"));
  expect(rows().map((row) => row.textContent)).toEqual(["bo@example.test"]);
  act(() => {
    rows()[0]?.click();
  });
  expect(chips()).toEqual([
    "Remove ana@example.test",
    "Remove bo@example.test",
  ]);
  expect(document.body.querySelector(".pop")).toBeNull();
  act(() => {
    section()
      ?.querySelector<HTMLButtonElement>(
        'button[aria-label="Remove ana@example.test"]',
      )
      ?.click();
  });
  expect(chips()).toEqual(["Remove bo@example.test"]);
  const requests: Request[] = [];
  const middleware = {
    onRequest: ({ request }: { request: Request }) => {
      requests.push(request);
      return Response.json({
        applied: true,
        actor: "admin",
        revision: "5",
        diff: {
          before: { role: "finance", revision: "4", people: ["ana"] },
          after: { role: "finance", revision: "5", people: ["bo"] },
        },
      });
    },
  };
  api.use(middleware);
  await act(async () => {
    section()
      ?.querySelector("form")
      ?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  api.eject(middleware);
  expect(await requests[0]?.json()).toEqual({
    role: "finance",
    revision: "4",
    people: ["bo@example.test"],
  });
});
it("shows a non-member refusal from the api as a refusal", async () => {
  const { client } = await openTeam("ready");
  await act(async () => {
    client.setQueryData(peopleQuery.queryKey, {
      complete: true,
      people: [
        {
          id: "ana",
          email: "ana@example.test",
          roles: ["finance"],
          assignments: [],
          access_now: "allow",
          decision: "allow",
          last_sign_in: null,
          rule_matches: [],
          rules: [],
          suspended: false,
          impersonate: "allowed",
          title: null,
          verified: true,
        },
      ],
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  const middleware = {
    onRequest: () =>
      Response.json(
        {
          error: "alert_editors.not_member",
          message: "That person is not in this team",
        },
        { status: 422 },
      ),
  };
  api.use(middleware);
  await act(async () => {
    document
      .querySelector('section[aria-label="Alert editors"] form')
      ?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  api.eject(middleware);
  const alert = document.querySelector(
    'section[aria-label="Alert editors"] [role="alert"]',
  );
  expect(alert?.textContent).toContain("alert_editors.not_member");
  expect(alert?.textContent).toContain("Only members of this team");
});

const home = (
  role: string,
  declared: boolean,
  heading: string | null = null,
) => ({
  role,
  heading,
  revision: "1",
  items: [],
  item_count: 0,
  declared,
});
const links = (table: string) =>
  [
    ...document.querySelectorAll(`table[aria-label="${table}"] a.link[title]`),
  ].map((link) => link.textContent);
it("lists the declared teams in the sidebar's order and by its names, and other roles apart", async () => {
  vi.spyOn(window, "scrollTo").mockImplementation(() => undefined);
  const seed = (client: QueryClient) => {
    client.setQueryData(teamsQuery.queryKey, [
      home("supply", true, "Supply chain"),
      home("finance", true),
      home("admin", false, "Everything"),
    ]);
    const [group, ...groups] = SHELL.groups;
    if (group === undefined) throw new Error("no group");
    client.setQueryData(shellQuery.queryKey, {
      ...SHELL,
      groups: [{ ...group, teams: ["supply", "finance"] }, ...groups],
      team_names: { supply: "Supply chain" },
    });
    // The admin is in one of the teams and holds the old role, too.
    client.setQueryData(ownHomeQuery.queryKey, {
      fallback: false,
      sections: [home("admin", false, "Everything"), home("finance", true)],
      next_cursor: null,
    });
    client.setQueryData(alertEditorsQuery.queryKey, {
      teams: ["admin", "viewer"].map((role) => ({
        role,
        declared: false,
        revision: "1",
        member_count: 1,
        team_alert_count: 0,
        editors: [{ id: "ana", name: "Ana", email: "ana@example.test" }],
      })),
    });
  };
  await openAt("/admin/curation", seed);
  expect(links("Teams")).toEqual(["Supply chain", "Finance"]);
  // A role with editors but no home is there too, once.
  expect(links("Not a team")).toEqual(["Everything", "Viewer"]);

  close();
  await openAt("/pages/sales/overview", seed);
  const switcher = document.querySelector<HTMLSelectElement>(
    'select[aria-label="Team"]',
  );
  expect(
    [...(switcher?.options ?? [])].slice(1).map((option) => option.text),
  ).toEqual(["Supply chain", "Finance"]);
});
it("says where to declare teams when the project has none", async () => {
  vi.spyOn(window, "scrollTo").mockImplementation(() => undefined);
  await openAt("/admin/curation", (client) => {
    client.setQueryData(teamsQuery.queryKey, []);
    client.setQueryData(alertEditorsQuery.queryKey, { teams: [] });
  });
  const main = document.querySelector("main");
  expect(main?.textContent).toContain("No teams yet");
  expect(main?.textContent).toContain("Teams are declared");
  expect(main?.querySelector("table")).toBeNull();
});
it("lets a home of a role that is no team only be cleared", async () => {
  vi.spyOn(window, "scrollTo").mockImplementation(() => undefined);
  await openAt("/admin/curation?team=admin", (client) => {
    const left = home("admin", false, "Everything");
    client.setQueryData(teamsQuery.queryKey, [left]);
    client.setQueryData(["curation", "team", "admin"], { sections: [left] });
    client.setQueryData(alertEditorsQuery.queryKey, { teams: [] });
  });
  const main = document.querySelector("main");
  expect(main?.querySelector("input")).toBeNull();
  expect(
    [...(main?.querySelectorAll("button") ?? [])].map(
      (button) => button.textContent,
    ),
  ).toEqual(["Clear home"]);
});
