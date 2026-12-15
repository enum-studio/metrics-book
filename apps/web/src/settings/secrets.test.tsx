import { act } from "react";
import type { Account } from "../api/account-reference";
import { afterEach, expect, it } from "vitest";
import {
  closeSecrets,
  HINTS,
  list,
  ME,
  ROWS,
  showSecrets,
} from "./secrets.fixture";
import { settingsGroups } from "./navigation";

afterEach(closeSecrets);

const NOT_ALLOWED = "You cannot open Secrets. Ask an admin for access.";

const text = () => document.body.textContent;
const heads = () =>
  [...document.querySelectorAll("thead th")].map((each) => each.textContent);
const groups = () =>
  [...document.querySelectorAll("th.table-group")].map(
    (each) => each.textContent,
  );
/** The cells of the row whose name is `name`, by column heading. */
function cells(name: string) {
  const found = [...document.querySelectorAll("tbody tr")].find(
    (each) => each.querySelector("code")?.textContent === name,
  );
  if (!found) throw new Error(`Missing row ${name}`);
  const byHeading: Record<string, string> = {};
  [...found.children].forEach((cell, index) => {
    byHeading[heads()[index] ?? ""] = cell.textContent;
  });
  return byHeading;
}

it("at Open shows the counts and when each container reported, and no name", async () => {
  await showSecrets({
    list: list({ secrets: [], not_shown: ROWS.length }),
    hints: { hints: {} },
  });
  expect(text()).toContain(
    "You can see how many secrets there are, not which.",
  );
  expect(text()).toContain(
    "api reported just now. jobs reported 12 min ago. 1 more is held on the server and not reported.",
  );
  const tiles = [...document.querySelectorAll("dl[aria-label=Counts] > div")];
  expect(tiles.map((each) => each.textContent)).toEqual([
    "5Set",
    "1Missing",
    "2Rotation due",
    "2Not set or not reported",
  ]);
  expect(document.querySelector("table")).toBeNull();
  expect(document.querySelector("input[type=search]")).toBeNull();
  for (const { name } of ROWS) expect(text()).not.toContain(name);
});

it("at Names for one area lists those rows and counts the rest", async () => {
  await showSecrets({
    list: list({
      secrets: ROWS.filter(({ area }) => area === "pipelines"),
      not_shown: 31,
    }),
    hints: { hints: {} },
  });
  expect(groups()).toEqual(["Pipelines 2"]);
  expect(text()).toContain("31 more secrets you may not see.");
  expect(text()).not.toContain("OPENAI_API_KEY");
  expect(heads()).toEqual(["Secret", "Used by", "Status", "Rotation"]);
});

it("says 1 more secret in the singular", async () => {
  await showSecrets({
    list: list({ secrets: ROWS.slice(0, 2), not_shown: 1 }),
    hints: { hints: {} },
  });
  expect(text()).toContain("1 more secret you may not see.");
});

it("at Names groups project areas first under human names, missing ones first, with no Last four column", async () => {
  await showSecrets({ hints: { hints: {} } });
  expect(groups()).toEqual([
    "Pipelines 2",
    "Syncs 1",
    "Connections 1",
    "Search 1",
    "App database and sessions 1",
    "Monitoring 1",
    "Backups 1",
    "Secrets provider 1",
  ]);
  expect(heads()).toEqual(["Secret", "Used by", "Status", "Rotation"]);
  const names = [...document.querySelectorAll("tbody code")].map(
    (each) => each.textContent,
  );
  expect(names.slice(0, 2)).toEqual([
    "SOURCES__ADS__DEVELOPER_TOKEN",
    "SOURCES__SHOP__ACCESS_TOKEN",
  ]);
  const name = document.querySelector("tbody code");
  expect(name?.className).toContain("font-mono");
  expect(text()).toContain("About SOURCES__ADS__DEVELOPER_TOKEN.");
  expect(text()).not.toContain("Only secrets marked as a vendor token");
  expect(text()).not.toContain("k3P9");
});

it("at Names and Hints shows the last four, one line where containers agree and one each where they differ", async () => {
  const { asked } = await showSecrets();
  expect(heads()).toEqual([
    "Secret",
    "Used by",
    "Status",
    "Rotation",
    "Last four",
  ]);
  expect(cells("SOURCES__SHOP__ACCESS_TOKEN")["Last four"]).toBe("…k3P9");
  expect(cells("OPENAI_API_KEY")["Last four"]).toBe("api …m4TAjobs …x7Qa");
  expect(cells("AUTH_SECRET")["Last four"]).toBe("No hint");
  expect(cells("SOURCES__ADS__DEVELOPER_TOKEN")["Last four"]).toBe("");
  expect(text()).toContain(
    "Only secrets marked as a vendor token show their last four characters.",
  );
  expect(asked.sort()).toEqual([
    "/api/v1/admin/secrets",
    "/api/v1/admin/secrets/hints",
  ]);
});

it("shows the same hint in two containers once", async () => {
  await showSecrets({
    hints: {
      hints: {
        OPENAI_API_KEY: [
          { container: "api", hint: "m4TA" },
          { container: "jobs", hint: "m4TA" },
        ],
      },
    },
  });
  expect(cells("OPENAI_API_KEY")["Last four"]).toBe("…m4TA");
});

it("shows what each container said where they differ, and one line where they agree", async () => {
  await showSecrets();
  // api set 30 days ago, jobs 3 days ago.
  expect(cells("OPENAI_API_KEY").Rotation).toBe(
    "api Rotate by 11 October 2027Set 15 November 2026" +
      "jobs Rotate by 7 November 2027Set 12 December 2026",
  );
  expect(cells("OPENAI_API_KEY").Status).toBe("Set");
  expect(cells("OPENAI_API_KEY")["Used by"]).toBe("api, jobs");
});

it("names each container's state when they differ", async () => {
  const split = ROWS.map((each) =>
    each.name === "OPENAI_API_KEY"
      ? {
          ...each,
          containers: each.containers.map((held) =>
            held.container === "jobs"
              ? { ...held, state: "not_reported" as const }
              : held,
          ),
        }
      : each,
  );
  await showSecrets({ list: list({ secrets: split }) });
  expect(cells("OPENAI_API_KEY").Status).toBe("api Setjobs Not reported");
});

it("says No hint only where the person may see one", async () => {
  const hints = { ...HINTS };
  delete hints.AUTH_SECRET;
  await showSecrets({ hints: { hints } });
  expect(cells("LEFTOVER_TOKEN")["Last four"]).toBe("No hint");
  expect(cells("AUTH_SECRET")["Last four"]).toBe("");
});

it("calls a rotation overdue only when the api says it is due", async () => {
  const early = ROWS.map((each) =>
    each.name === "LEFTOVER_TOKEN"
      ? {
          ...each,
          containers: each.containers.map((held) => ({
            ...held,
            rotate_by: "2026-12-14T12:00:00Z",
            due: false,
          })),
        }
      : each,
  );
  await showSecrets({ list: list({ secrets: early }) });
  expect(cells("LEFTOVER_TOKEN").Rotation).toContain(
    "Rotate by 14 December 2026",
  );
});

it("gives a container without a value no line under Last four", async () => {
  const split = ROWS.map((each) =>
    each.name === "OPENAI_API_KEY"
      ? {
          ...each,
          required: false,
          containers: each.containers.map((held) =>
            held.container === "api"
              ? { ...held, state: "missing" as const, since: null }
              : held,
          ),
        }
      : each,
  );
  await showSecrets({
    list: list({ secrets: split }),
    hints: { hints: { OPENAI_API_KEY: [{ container: "jobs", hint: "x7Qa" }] } },
  });
  expect(cells("OPENAI_API_KEY")["Last four"]).toBe("…x7Qa");
});

it("words each state and rotation as the spec does", async () => {
  await showSecrets();
  expect(cells("SOURCES__ADS__DEVELOPER_TOKEN").Status).toBe("Missing");
  expect(cells("SOURCES__ADS__DEVELOPER_TOKEN").Rotation).toBe("No date");
  expect(cells("BACKUP_DATABASE_URL").Status).toBe("Not set, optional");
  expect(cells("ALERT_SLACK_WEBHOOK_URL").Status).toBe(
    "Not reportedalertmanager: This container does not report. Ask whoever runs the server.",
  );
  expect(cells("HOST_ONLY_KEY").Status).toBe("Held on the server");
  expect(cells("LEFTOVER_TOKEN")["Used by"]).toBe("Nothing uses this");
  expect(cells("SOURCES__SHOP__ACCESS_TOKEN").Rotation).toBe(
    "Rotation overdue by 12 daysSet 7 January 2026",
  );
  expect(cells("DESTINATION__CRM__API_KEY").Rotation).toBe(
    "Rotate by 24 DecemberSet 15 November 2026",
  );
  expect(cells("AUTH_SECRET").Rotation).toBe(
    "Rotate by 25 March 2027 or soonerFirst seen 15 November 2026, may be olderMay have been replaced on 10 December 2026",
  );
  const warning = [...document.querySelectorAll("td .text-warning")].map(
    (each) => each.textContent,
  );
  expect(warning).toEqual([
    "Rotation overdue by 12 days",
    "Rotate by 24 December",
  ]);
});

it("counts a missing secret in red and a due one as a warning", async () => {
  await showSecrets();
  const classes = [
    ...document.querySelectorAll("dl[aria-label=Counts] dd"),
  ].map((each) => each.className);
  expect(classes[1]).toContain("text-worse");
  expect(classes[2]).toContain("text-warning");
});

it("shows how to get a secret as text, and links only an https address", async () => {
  const hostile = ROWS.map((each) =>
    each.name === "LEFTOVER_TOKEN"
      ? {
          ...each,
          how_to_get:
            "Ask for it at http://plain.example.com or javascript:alert(1) or <b>this</b> or https://admin.example.com@evil.example/x or https://\u0430dmin.example.com/x",
        }
      : each,
  );
  await showSecrets({ list: list({ secrets: hostile }) });
  const links = [...document.querySelectorAll<HTMLAnchorElement>("tbody a")];
  expect(links.map((each) => each.href)).toEqual([
    "https://admin.example.com/tokens",
  ]);
  expect(links[0]?.rel).toContain("noreferrer");
  expect(text()).toContain("Create a token at");
  expect(text()).toContain(
    "Ask for it at http://plain.example.com or javascript:alert(1) or <b>this</b>",
  );
  expect(document.querySelector("tbody b")).toBeNull();
});

it("tells a stale report from another version and from no report yet", async () => {
  const [api, jobs] = list().containers;
  if (!api || !jobs) throw new Error("Missing fixture");
  await showSecrets({
    list: list({
      containers: [
        { ...api, stale: true, reported_at: "2026-12-14T06:10:00Z" },
        { ...jobs, other_version: true },
        {
          container: "worker",
          reported_at: null,
          stale: false,
          other_version: false,
        },
      ],
    }),
  });
  const notices = [...document.querySelectorAll(".mb-notice")].map(
    (each) => each.textContent,
  );
  expect(notices).toEqual([
    "api last reported 14 December, 06:10 UTC. It may be stopped, or unable to reach its secrets provider. Its rows show what it reported then, without hints.",
    "jobs is running another version. Its rows show no hint, and a name it does not know shows as not reported.",
    "worker has not reported. It reports when it starts.",
  ]);
  expect(text()).toContain("worker has not reported.");
});

it("searches names, descriptions and what uses them, and keeps the text out of the address", async () => {
  await showSecrets();
  const field = document.querySelector<HTMLInputElement>(
    "input[aria-label='Find a secret']",
  );
  if (!field) throw new Error("Missing the search field");
  const type = (value: string) => {
    act(() => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value",
      )?.set?.call(field, value);
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
  };
  type("crm_segments");
  expect(groups()).toEqual(["Syncs 1"]);
  type("nothing like it");
  expect(text()).toContain("No secret matches");
  expect(location.href).not.toContain("nothing");
  expect(location.hash).toBe("");
});

it("says there are no project secrets when only the core's are listed", async () => {
  await showSecrets({
    list: list({ secrets: ROWS.filter(({ origin }) => origin === "core") }),
  });
  expect(text()).toContain("This project has no secrets of its own yet.");
});

it("answers a refusal with the sentence and shows no count, row or hint", async () => {
  await showSecrets({
    list: { status: 403, body: { error: "forbidden", message: NOT_ALLOWED } },
  });
  expect(text()).toContain(NOT_ALLOWED);
  expect(document.querySelector("dl, table")).toBeNull();
  for (const { name } of ROWS) expect(text()).not.toContain(name);
  expect(text()).not.toContain("k3P9");
});

it("answers an unavailable api with its message, no count and no row", async () => {
  await showSecrets({
    list: {
      status: 503,
      body: { error: "unavailable", message: "Metrics Book is unavailable." },
    },
  });
  expect(text()).toContain("Metrics Book is unavailable.");
  expect(document.querySelector("dl, table")).toBeNull();
  expect(text()).not.toContain("k3P9");
});

it("keeps the rows and says so when the last four characters cannot be read", async () => {
  await showSecrets({
    hints: {
      status: 503,
      body: { error: "unavailable", message: "Metrics Book is unavailable." },
    },
  });
  expect(text()).toContain("OPENAI_API_KEY");
  expect(text()).toContain(
    "The last four characters cannot be read right now.",
  );
  expect(heads()).not.toContain("Last four");
});

it("takes the last four characters away when only their refresh fails", async () => {
  const { answers, client } = await showSecrets();
  expect(text()).toContain("k3P9");
  answers.hints = {
    status: 503,
    body: { error: "unavailable", message: "Metrics Book is unavailable." },
  };
  await act(async () => {
    await client.invalidateQueries({ queryKey: ["secrets"] });
    await new Promise((resolve) => setTimeout(resolve, 5));
  });
  expect(text()).toContain("SOURCES__SHOP__ACCESS_TOKEN");
  for (const hint of ["k3P9", "7fQa", "m4TA", "x7Qa"])
    expect(text()).not.toContain(hint);
  expect(text()).toContain(
    "The last four characters cannot be read right now.",
  );
});

it.each<[string, Account]>([
  ["absent", { ...ME, may_open_secrets: undefined }],
  ["false", { ...ME, may_open_secrets: false }],
  [
    "an anonymous visitor",
    { ...ME, kind: "anonymous", may_open_secrets: undefined },
  ],
])("does not ask the api when the profile says %s", async (_case, me) => {
  const { asked } = await showSecrets({ me });
  expect(text()).toContain(NOT_ALLOWED);
  expect(asked).toEqual([]);
});

it("puts the entry in Workspace on may_open_secrets alone", () => {
  const entry = (...args: Parameters<typeof settingsGroups>) =>
    settingsGroups(...args)
      .find(({ heading }) => heading === "Workspace")
      ?.pages.map(({ to }) => to)
      .filter((to) => to === "/settings/secrets");
  // A person who is not an admin but may open it.
  expect(entry(false, false, true)).toEqual(["/settings/secrets"]);
  // An admin whom the profile does not allow.
  expect(entry(true, false, false)).toEqual([]);
  expect(entry(true, false)).toEqual([]);
  // Both, and the public demo.
  expect(entry(true, false, true)).toEqual(["/settings/secrets"]);
  expect(entry(true, true, true)).toEqual([]);
});
