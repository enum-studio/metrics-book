import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { close, openAt } from "../pages/test-open";
import { readTeam, teamsQuery } from "../api/curation";
import { ApiError } from "../api/client";
import { alertEditorsQuery, setAlertEditors } from "./alert-editor-data";
import { peopleQuery } from "./data";
import { reportsQuery } from "../reports/data";
vi.mock(import("./alert-editor-data"), async (original) => ({
  ...(await original()),
  setAlertEditors: vi.fn(),
}));
vi.mock(import("../api/curation"), async (original) => ({
  ...(await original()),
  readTeam: vi.fn(),
}));
afterEach(close);

const person = (email: string, title: string | null, roles = ["finance"]) => ({
  id: email,
  email,
  roles,
  assignments: [],
  access_now: "allow" as const,
  decision: "allow",
  last_sign_in: null,
  rule_matches: [],
  rules: [],
  suspended: false,
  impersonate: "allowed" as const,
  title,
  verified: true,
});
const PEOPLE = [
  person("ana@example.test", "Controller"),
  person("bo@example.test", "Analyst"),
  person("cy@example.test", null),
  person("di@example.test", null, ["sales"]),
];
async function open(editors: string[]) {
  return openAt("/admin/curation?team=finance", (client) => {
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
    client.setQueryData(alertEditorsQuery.queryKey, {
      teams: [
        {
          role: "finance",
          revision: "4",
          member_count: 3,
          declared: true,
          team_alert_count: 0,
          editors: editors.map((email) => ({ id: email, name: "Ed", email })),
        },
      ],
    });
    client.setQueryData(peopleQuery.queryKey, {
      people: PEOPLE,
      complete: true,
    });
  });
}
const section = () =>
  document.querySelector('section[aria-label="Alert editors"]');
const chips = () =>
  Array.from(section()?.querySelectorAll("ul button") ?? []).map((chip) =>
    chip.getAttribute("aria-label"),
  );
const rows = () =>
  Array.from(document.body.querySelectorAll<HTMLElement>("button.opt-row")).map(
    (row) => row.textContent,
  );
const search = () =>
  document.body.querySelector<HTMLInputElement>("input.pop-search");
const addButton = () =>
  section()?.querySelector<HTMLButtonElement>("button[aria-haspopup]");
const openPicker = () => {
  act(() => {
    addButton()?.click();
  });
};
const type = (text: string) => {
  act(() => {
    const input = search();
    if (!input) throw new Error("Missing search");
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )?.set?.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
};
const key = (target: Element | null, name: string) => {
  act(() => {
    target?.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: name,
        bubbles: true,
        cancelable: true,
      }),
    );
  });
};

it("offers only team members who are not editors, and filters as you type", async () => {
  await open(["ana@example.test"]);
  expect(section()?.querySelector("datalist")).toBeNull();
  expect(document.body.querySelector(".pop")).toBeNull();
  openPicker();
  expect(rows()).toEqual(["bo@example.testAnalyst", "cy@example.test"]);
  type("anal");
  expect(rows()).toEqual(["bo@example.testAnalyst"]);
  type("CY@");
  expect(rows()).toEqual(["cy@example.test"]);
  type("nobody");
  expect(rows()).toEqual([]);
  expect(document.body.querySelector(".pop")?.textContent).toContain(
    "No one matches",
  );
});

it("adds the first match as a chip on Enter and closes", async () => {
  await open(["ana@example.test"]);
  openPicker();
  type("cy");
  key(search(), "Enter");
  expect(chips()).toEqual([
    "Remove ana@example.test",
    "Remove cy@example.test",
  ]);
  expect(document.body.querySelector(".pop")).toBeNull();
});

it("adds a person as a chip on a click", async () => {
  await open([]);
  openPicker();
  act(() => {
    document.body.querySelectorAll<HTMLElement>("button.opt-row")[1]?.click();
  });
  expect(chips()).toEqual(["Remove bo@example.test"]);
  expect(document.body.querySelector(".pop")).toBeNull();
});

it("closes on Escape without adding anyone", async () => {
  await open(["ana@example.test"]);
  openPicker();
  key(search(), "Escape");
  expect(document.body.querySelector(".pop")).toBeNull();
  expect(chips()).toEqual(["Remove ana@example.test"]);
});

it("says so when everyone is already an editor", async () => {
  await open(["ana@example.test", "bo@example.test", "cy@example.test"]);
  openPicker();
  expect(document.body.querySelector(".pop")?.textContent).toContain(
    "Everyone in Finance is already an editor",
  );
  expect(search()).toBeNull();
});

/** A role with alert editors that shell.yml does not declare as a team. */
async function openLeftover(team_alert_count: number) {
  vi.spyOn(window, "scrollTo").mockImplementation(() => undefined);
  const opened = await openAt("/admin/curation?team=finance", (client) => {
    client.setQueryData(teamsQuery.queryKey, []);
    client.setQueryDefaults(["curation", "team"], { retry: false });
    vi.mocked(readTeam).mockRejectedValueOnce(
      new ApiError(400, "curation.unknown_team", "No such team."),
    );
    client.setQueryData(alertEditorsQuery.queryKey, {
      teams: [
        {
          role: "finance",
          revision: "4",
          member_count: 3,
          declared: false,
          team_alert_count,
          editors: [{ id: "ana", name: "Ana", email: "ana@example.test" }],
        },
      ],
    });
    client.setQueryData(peopleQuery.queryKey, {
      people: PEOPLE,
      complete: true,
    });
  });
  await act(() => new Promise((settle) => setTimeout(settle, 20)));
  return opened;
}

it("appoints an editor for a role that is no team only while it has alerts to remove", async () => {
  await openLeftover(1);
  expect(addButton()?.disabled).toBe(false);
  close();
  await openLeftover(0);
  expect(chips()).toEqual(["Remove ana@example.test"]);
  expect(addButton()).toBeNull();
});

it("goes back to the teams once the last editor of such a role is removed", async () => {
  vi.mocked(setAlertEditors).mockResolvedValueOnce({
    applied: true,
    actor: "viewer",
    revision: "5",
    diff: {
      before: { role: "finance", revision: "4", people: ["ana"] },
      after: { role: "finance", revision: "5", people: [] },
    },
  });
  const { router } = await openLeftover(0);
  act(() => {
    section()?.querySelector<HTMLElement>("ul button")?.click();
  });
  await act(async () => {
    section()?.querySelector("form")?.requestSubmit();
    await new Promise((settle) => setTimeout(settle, 20));
  });
  expect(vi.mocked(setAlertEditors).mock.calls[0]?.[0]).toEqual({
    role: "finance",
    revision: "4",
    people: [],
  });
  expect(router.state.location.href).toBe("/admin/curation");
  expect(document.querySelector('main [role="alert"]')).toBeNull();
});
