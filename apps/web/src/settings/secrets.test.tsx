import { act } from "react";
import type { Account } from "../api/account-reference";
import { afterEach, expect, it, vi } from "vitest";
import { useDialogs } from "../shell/dialog-test";
import {
  chooseType,
  closeSecrets,
  list,
  ME,
  openSecret,
  ROWS,
  showSecrets,
} from "./secrets.fixture";
import { settingsGroups } from "./navigation";
import { stepsOf } from "./secret-panel";

useDialogs();
afterEach(closeSecrets);

const NOT_ALLOWED = "You cannot open Secrets. Ask an admin for access.";

const text = () => document.body.textContent;
const heads = () =>
  [...document.querySelectorAll("thead th")].map(
    (each) => (each.querySelector(".data-heading-text") ?? each).textContent,
  );
const groups = () =>
  [...document.querySelectorAll("th.table-group")].map(
    (each) => each.textContent,
  );
const named = () =>
  [...document.querySelectorAll("tbody code.block")].map(
    (each) => each.textContent,
  );
/** The facts of an open panel by name, each container's line as its own part. */
const facts = (panel: HTMLElement) =>
  Object.fromEntries(
    [...panel.querySelectorAll("dt")].map((term) => {
      const value = term.nextElementSibling;
      const lines = [...(value?.querySelectorAll(".grid > span") ?? [])];
      return [
        term.textContent,
        lines.length > 0 ? lines.map(shownText).join(" | ") : shownText(value),
      ];
    }),
  );
/** What a person sees: the words a (?) holds for screen readers are hidden. */
function shownText(element: Element | null) {
  const copy = element?.cloneNode(true) as Element | undefined;
  copy?.querySelectorAll("[hidden]").forEach((each) => {
    each.remove();
  });
  return copy?.textContent ?? "";
}
/** The words behind each (?) in `within`. */
const explained = (within: ParentNode) =>
  [...within.querySelectorAll(".hint [hidden]")].map(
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
  expect(text()).toContain("Reported 12 min ago");
  expect(explained(document)).toContain(
    "api reported just now. jobs reported 12 min ago. 1 more is held on the server and not reported.",
  );
  const tiles = [...document.querySelectorAll("dl[aria-label=Counts] > div")];
  expect(tiles.map((each) => each.textContent)).toEqual([
    "5Set",
    "1Missing",
    "2Replace soon",
    "1Not reported",
    "1Optional, not in use",
  ]);
  expect(document.querySelector("table")).toBeNull();
  expect(document.querySelector("input[type=search], select")).toBeNull();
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
  expect(heads()).toEqual(["Secret", "Used by", "Status", "Replace by"]);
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
  expect(heads()).toEqual(["Secret", "Used by", "Status", "Replace by"]);
  expect(named().slice(0, 2)).toEqual([
    "SOURCES__ADS__DEVELOPER_TOKEN",
    "SOURCES__SHOP__ACCESS_TOKEN",
  ]);
  // The list leads with a name to read; what it is for waits in the panel.
  expect(document.querySelector("tbody button")?.textContent).toBe(
    "Ads developer token",
  );
  expect(text()).not.toContain("About SOURCES__ADS__DEVELOPER_TOKEN.");
  expect(text()).not.toContain("Only secrets marked as a vendor token");
  expect(text()).not.toContain("k3P9");
});

it("at Names and Hints shows the last four, one where containers agree and each where they differ", async () => {
  const { asked } = await showSecrets();
  expect(heads()).toEqual([
    "Secret",
    "Used by",
    "Status",
    "Replace by",
    "Last four",
  ]);
  expect(cells("SOURCES__SHOP__ACCESS_TOKEN")["Last four"]).toBe("…k3P9");
  expect(cells("OPENAI_API_KEY")["Last four"]).toBe("…m4TA …x7Qa");
  expect(cells("AUTH_SECRET")["Last four"]).toBe("");
  expect(cells("SOURCES__ADS__DEVELOPER_TOKEN")["Last four"]).toBe("");
  expect(explained(document)).toContain(
    "Only secrets marked as a vendor token show their last four characters.",
  );
  expect(facts(openSecret("OPENAI_API_KEY"))["Last four"]).toBe(
    "api | …m4TA | jobs | …x7Qa",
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

it("lists the first day a container needs a new value, and each container's in the panel", async () => {
  await showSecrets();
  // api set 30 days ago, jobs 3 days ago.
  expect(cells("OPENAI_API_KEY")["Replace by"]).toBe("11 October 2027");
  expect(cells("OPENAI_API_KEY").Status).toBe("Set");
  expect(cells("OPENAI_API_KEY")["Used by"]).toBe("api, jobs");
  expect(facts(openSecret("OPENAI_API_KEY"))).toMatchObject({
    Status: "Set",
    "Used by": "api, jobs",
    "Set on": "api | 15 November 2026 | jobs | 12 December 2026",
    "Replace by": "api | 11 October 2027 | jobs | 7 November 2027",
    "Replace every": "330 days",
  });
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
  expect(cells("OPENAI_API_KEY").Status).toBe("Set in api");
  const panel = openSecret("OPENAI_API_KEY");
  expect(facts(panel).Status).toBe("api | Set | jobs | Not reported");
  // jobs does report; it only did not know this name.
  expect(explained(panel)).toEqual([]);
});

it("names the container without a hint beside one that has it, and the one that never reports", async () => {
  const [key] = ROWS.filter(({ name }) => name === "OPENAI_API_KEY");
  const [none] = ROWS.filter(({ name }) => name === "ALERT_SLACK_WEBHOOK_URL");
  if (!key || !none) throw new Error("Missing fixture");
  const unknown = none.containers.flatMap((held) => [
    { ...held, container: "jobs" },
    held,
  ]);
  await showSecrets({
    list: list({ secrets: [key, { ...none, containers: unknown }] }),
    hints: {
      hints: { OPENAI_API_KEY: [{ container: "api", hint: "m4TA" }] },
    },
  });
  expect(facts(openSecret("OPENAI_API_KEY"))["Last four"]).toBe(
    "api | …m4TA | jobs | No hint",
  );
  const alert = openSecret("ALERT_SLACK_WEBHOOK_URL");
  expect(facts(alert).Status).toBe(
    "jobs | Not reported | alertmanager | Not reported",
  );
  expect(explained(alert)).toEqual([
    "alertmanager does not report. Ask whoever runs the server.",
  ]);
});

it("closes the panel back to its row, and for good when its secret leaves the list", async () => {
  const { answers, client } = await showSecrets();
  const name = "SOURCES__SHOP__ACCESS_TOKEN";
  const closer =
    openSecret(name).querySelector<HTMLElement>("[aria-label=Close]");
  act(() => {
    closer?.click();
  });
  expect(document.querySelector("dialog")).toBeNull();
  expect(document.activeElement?.id).toBe(`secret-${name}`);

  openSecret(name);
  for (const secrets of [ROWS.filter((each) => each.name !== name), ROWS]) {
    answers.list = list({ secrets });
    await act(async () => {
      await client.invalidateQueries({ queryKey: ["secrets"] });
      await new Promise((resolve) => setTimeout(resolve, 5));
    });
    expect(document.querySelector("dialog")).toBeNull();
  }
});

it("has no Last four column when no secret shows any", async () => {
  await showSecrets({ hints: { hints: { AUTH_SECRET: [] } } });
  expect(heads()).not.toContain("Last four");
  const panel = openSecret("AUTH_SECRET");
  expect(facts(panel)["Last four"]).toBe("No hint");
  expect(explained(panel)).toContain(
    "Only secrets marked as a vendor token show their last four characters.",
  );
  // This person may not see any of it.
  expect(facts(openSecret("OPENAI_API_KEY"))["Last four"]).toBeUndefined();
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
  expect(cells("LEFTOVER_TOKEN")["Replace by"]).toBe("14 December 2026");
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

it("words each state and date", async () => {
  await showSecrets();
  toggleFold("Backups");
  expect(cells("SOURCES__ADS__DEVELOPER_TOKEN").Status).toBe("Missing");
  expect(cells("SOURCES__ADS__DEVELOPER_TOKEN")["Replace by"]).toBe("");
  expect(cells("BACKUP_DATABASE_URL").Status).toBe("Not set, optional");
  expect(cells("ALERT_SLACK_WEBHOOK_URL").Status).toBe("Not reported");
  expect(cells("HOST_ONLY_KEY").Status).toBe("Held on the server");
  expect(cells("LEFTOVER_TOKEN")["Used by"]).toBe("Nothing uses this");
  expect(cells("SOURCES__SHOP__ACCESS_TOKEN")["Replace by"]).toBe(
    "12 days overdue",
  );
  expect(cells("DESTINATION__CRM__API_KEY")["Replace by"]).toBe(
    "24 December 2026",
  );
  expect(cells("DESTINATION__CRM__API_KEY")["Used by"]).toBe("CRM segments");
  const warning = [...document.querySelectorAll("td .text-warning")].map(
    (each) => each.textContent,
  );
  expect(warning).toEqual(["12 days overdue", "24 December 2026"]);
});

it("says in the panel why a date may be wrong and who does not report", async () => {
  await showSecrets();
  const auth = openSecret("AUTH_SECRET");
  expect(facts(auth)).toMatchObject({
    "Set on": "First seen 15 November 2026",
    "Replace by": "25 March 2027",
  });
  expect(explained(auth)).toEqual([
    "The first report already had this value, so it may be older. It may have been replaced on 10 December 2026.",
    "Only secrets marked as a vendor token show their last four characters.",
  ]);
  const alert = openSecret("ALERT_SLACK_WEBHOOK_URL");
  expect(facts(alert).Status).toBe("Not reported");
  expect(explained(alert)).toEqual([
    "alertmanager does not report. Ask whoever runs the server.",
  ]);
  expect(facts(openSecret("HOST_ONLY_KEY"))).toEqual({
    Status: "Held on the server",
    "Used by": "host",
    "Replace every": "330 days",
  });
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
            "Ask for it at http://plain.example.com or javascript:alert(1) or <b>this</b> or https://admin.example.com@evil.example/x or https://\u0430dmin.example.com/x or https://login.example.co`m/tokens`",
        }
      : each,
  );
  await showSecrets({ list: list({ secrets: hostile }) });
  const shop = openSecret("SOURCES__SHOP__ACCESS_TOKEN");
  const links = [...shop.querySelectorAll("a")];
  expect(shop.textContent).toContain("Create a token at");
  expect(links.map((each) => each.href)).toEqual([
    "https://admin.example.com/tokens",
  ]);
  expect(links[0]?.rel).toContain("noreferrer");
  const leftover = openSecret("LEFTOVER_TOKEN");
  expect(leftover.textContent).toContain(
    "Ask for it at http://plain.example.com or javascript:alert(1) or <b>this</b>",
  );
  expect(leftover.querySelector("a, b")).toBeNull();
});

it("gives a command its own line to copy and leaves the words around it whole", async () => {
  const command = "bash tools/mint.sh | mb secrets set LEFTOVER_TOKEN";
  const told = ROWS.map((each) =>
    each.name === "LEFTOVER_TOKEN"
      ? {
          ...each,
          description: "Token with the `feed` scope and `<b>x</b>`",
          how_to_get: `Locally, \`${command}\`; in production, a token with the \`feed\` scope from https://admin.example.com/tokens.`,
        }
      : each,
  );
  await showSecrets({ list: list({ secrets: told }) });
  const copied = vi.fn(() => Promise.resolve());
  vi.stubGlobal("navigator", { clipboard: { writeText: copied } });
  const panel = openSecret("LEFTOVER_TOKEN");
  expect(panel.textContent).not.toContain("`");
  expect(panel.textContent).toContain("Token with the feed scope and <b>x</b>");
  expect(panel.querySelector("b")).toBeNull();
  const how = panel.querySelector("[aria-label='How to get it']");
  expect([...(how?.querySelectorAll("p") ?? [])].map(shownText)).toEqual([
    "Locally",
    "In production, a token with the feed scope from https://admin.example.com/tokens.",
  ]);
  expect(how?.querySelector("a")?.href).toBe(
    "https://admin.example.com/tokens",
  );
  await act(async () => {
    how?.querySelector<HTMLElement>("[aria-label='Copy command']")?.click();
    await Promise.resolve();
  });
  expect(copied).toHaveBeenCalledWith(command);
});

it.each([
  ["", []],
  ["Ask the owner.", [["words", "Ask the owner."]]],
  ["Set `feed`.", [["words", "Set `feed`."]]],
  ["`mb x y`", [["command", "mb x y"]]],
  ["``mb x y``", [["command", "mb x y"]]],
  [
    "Run `mb x y` and paste it.",
    [
      ["words", "Run"],
      ["command", "mb x y"],
      ["words", "and paste it."],
    ],
  ],
  [
    "Open `settings`, then run `mb x y`.",
    [
      ["words", "Open `settings`, then run"],
      ["command", "mb x y"],
    ],
  ],
  [
    "Give it `read_orders`, `read_products` and `read_all`.",
    [["words", "Give it `read_orders`, `read_products` and `read_all`."]],
  ],
  // What nobody sees is never offered to copy.
  ["`mb\u200b x`", [["words", "`mb\u200b x`"]]],
  ["`mb \u202ex`", [["words", "`mb \u202ex`"]]],
  ["`mb a\u00a0x`", [["words", "`mb a\u00a0x`"]]],
  ["`mb \u3164x`", [["words", "`mb \u3164x`"]]],
  ["`mb a\u2800x`", [["words", "`mb a\u2800x`"]]],
  ["`mb x\rmb y`", [["words", "`mb x\rmb y`"]]],
  ["An odd ` mark stays", [["words", "An odd ` mark stays"]]],
  [
    "An odd ` mark, then run `mb x y`.",
    [["words", "An odd ` mark, then run `mb x y`."]],
  ],
  [
    "`mb x y`. https://example.com/x has more.",
    [
      ["command", "mb x y"],
      ["words", "https://example.com/x has more."],
    ],
  ],
  [
    "`mb x y`.env is written!",
    [
      ["command", "mb x y"],
      ["words", ".env is written!"],
    ],
  ],
  [
    "`mb x y`, config.yml holds it.",
    [
      ["command", "mb x y"],
      ["words", "config.yml holds it."],
    ],
  ],
  [
    "Run `mb x y` (or `mb z w`).",
    [
      ["words", "Run"],
      ["command", "mb x y"],
      ["words", "(or"],
      ["command", "mb z w"],
    ],
  ],
])("splits %j into words and commands", (text, steps) => {
  expect(
    stepsOf(text).map(({ command, words }) =>
      command === "" ? ["words", words] : ["command", command],
    ),
  ).toEqual(steps);
});

it("filters by type, with the choice in the address", async () => {
  await showSecrets({ search: "?type=syncs" });
  expect(groups()).toEqual(["Syncs 1"]);
  const options = [...document.querySelectorAll("option")].map(
    (each) => each.textContent,
  );
  expect(options.slice(0, 3)).toEqual([
    "All types",
    "Pipelines (2)",
    "Syncs (1)",
  ]);
  expect(options).toHaveLength(9);
  await chooseType("pipelines");
  expect(location.search).toBe("?type=pipelines");
  expect(groups()).toEqual(["Pipelines 2"]);
  await chooseType("");
  expect(location.search).toBe("");
  expect(groups()).toHaveLength(8);
});

it("says so when the address names a type with no secret", async () => {
  await showSecrets({ search: "?type=dbt" });
  expect(text()).toContain("No secret matches");
  expect(document.querySelector("select")?.value).toBe("dbt");
});

it("tells one login per market apart by its market, together and missing first", async () => {
  const [, shop] = ROWS;
  if (!shop) throw new Error("Missing fixture");
  const market = (code: string, state: "set" | "missing" = "set") => ({
    ...shop,
    name: `SOURCES__SHOP__${code}__PASSWORD`,
    state,
  });
  await showSecrets({
    list: list({
      secrets: [
        market("SE"),
        shop,
        market("SAUDI_ARABIA"),
        market("UAE", "missing"),
      ],
    }),
  });
  expect(
    [...document.querySelectorAll("tbody button")].map(
      (each) => each.textContent,
    ),
  ).toEqual([
    "UAE Shop password",
    "SE Shop password",
    "Saudi Arabia Shop password",
    "Shop access token",
  ]);
  // The panel is headed by the same words as its row.
  expect(
    openSecret("SOURCES__SHOP__SAUDI_ARABIA__PASSWORD").querySelector("h2")
      ?.textContent,
  ).toBe("Saudi Arabia Shop password");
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

/** An optional secret set nowhere, as the api answers it. */
function unused(name: string, over: Partial<(typeof ROWS)[number]> = {}) {
  const base = ROWS.find((each) => each.name === "BACKUP_DATABASE_URL");
  if (!base) throw new Error("Missing fixture");
  return { ...base, name, description: `About ${name}.`, ...over };
}
const foldButtons = () => [
  ...document.querySelectorAll<HTMLButtonElement>(
    "tbody button[aria-expanded]",
  ),
];
const folds = () =>
  foldButtons().map((button) => [
    button.closest("th")?.textContent,
    button.getAttribute("aria-expanded"),
  ]);
function toggleFold(area: string) {
  const button = foldButtons().find((each) =>
    each.getAttribute("aria-label")?.endsWith(` in ${area}`),
  );
  if (!button) throw new Error(`No fold in ${area}`);
  act(() => {
    button.click();
  });
}
function search(value: string) {
  const field = document.querySelector<HTMLInputElement>(
    "input[aria-label='Find a secret']",
  );
  if (!field) throw new Error("Missing the search field");
  act(() => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )?.set?.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

it("folds optional secrets set nowhere at the end of their area, and opens them with their first sentence", async () => {
  await showSecrets({
    list: list({
      secrets: [
        ...ROWS,
        unused("SOURCES__OLD__TOKEN", {
          area: "pipelines",
          description: "Token of the `old` shop. Only for a move.",
        }),
        unused("SOURCES__OLD__KEY", { area: "pipelines" }),
      ],
    }),
  });
  expect(folds()).toEqual([
    ["2 optional, not in use", "false"],
    ["1 optional, not in use", "false"],
  ]);
  expect(named()).not.toContain("SOURCES__OLD__TOKEN");
  // An area of nothing else shows only its fold; the heading counts them all.
  expect(groups()).toContain("Backups 1");
  expect(named()).not.toContain("BACKUP_DATABASE_URL");
  // Required and missing, and not reported, stay in view.
  expect(named()).toContain("SOURCES__ADS__DEVELOPER_TOKEN");
  expect(named()).toContain("ALERT_SLACK_WEBHOOK_URL");
  toggleFold("Pipelines");
  expect(named().slice(0, 4)).toEqual([
    "SOURCES__ADS__DEVELOPER_TOKEN",
    "SOURCES__SHOP__ACCESS_TOKEN",
    "SOURCES__OLD__TOKEN",
    "SOURCES__OLD__KEY",
  ]);
  expect(cells("SOURCES__OLD__TOKEN").Secret).toContain(
    "Token of the old shop.",
  );
  expect(text()).not.toContain("Only for a move.");
  expect(text()).not.toContain("About SOURCES__SHOP__ACCESS_TOKEN.");
  toggleFold("Pipelines");
  expect(named()).not.toContain("SOURCES__OLD__TOKEN");
});

it("keeps an optional secret that one container holds out of the fold and its count", async () => {
  const half = unused("HALF_SET_KEY", {
    containers: [
      ...unused("x").containers,
      ...unused("x").containers.map((held) => ({
        ...held,
        container: "api",
        state: "set" as const,
      })),
    ],
  });
  const { summary } = list();
  await showSecrets({
    list: list({
      secrets: [...ROWS, half],
      summary: { ...summary, not_set: 2, not_reported: 0 },
    }),
  });
  expect(named()).toContain("HALF_SET_KEY");
  const tiles = [...document.querySelectorAll("dl[aria-label=Counts] > div")];
  expect(tiles.map((each) => each.textContent)).toEqual([
    "5Set",
    "1Missing",
    "2Replace soon",
    "1Optional, not in use",
  ]);
  expect(tiles.at(-1)?.querySelector("dd")?.className).toContain(
    "text-ink-muted",
  );
});

it("keeps an optional secret in view while a container has not reported it", async () => {
  const held = unused("x").containers;
  const unknown = held.map((each) => ({
    ...each,
    container: "alertmanager",
    state: "not_reported" as const,
  }));
  const { summary } = list();
  await showSecrets({
    list: list({
      secrets: [
        ...ROWS,
        unused("HALF_KNOWN_KEY", { containers: [...held, ...unknown] }),
        unused("MISSING_TWICE_KEY", {
          containers: [
            ...held,
            ...held.map((each) => ({ ...each, container: "api" })),
          ],
        }),
      ],
      summary: { ...summary, not_set: 3 },
    }),
  });
  expect(named()).toContain("HALF_KNOWN_KEY");
  expect(cells("HALF_KNOWN_KEY").Status).toBe("Not set, optional in jobs");
  // Missing in every container that uses it, so it waits in the fold.
  expect(named()).not.toContain("MISSING_TWICE_KEY");
  expect(folds()).toEqual([["2 optional, not in use", "false"]]);
  const tiles = [...document.querySelectorAll("dl[aria-label=Counts] > div")];
  expect(tiles.at(-1)?.textContent).toBe("2Optional, not in use");
});

it("opens the fold that holds a match, and lets it be closed", async () => {
  await showSecrets();
  search("BACKUP_DATABASE");
  expect(folds()).toEqual([["1 optional, not in use", "true"]]);
  expect(named()).toEqual(["BACKUP_DATABASE_URL"]);
  toggleFold("Backups");
  expect(named()).toEqual([]);
  search("");
  expect(folds()).toEqual([["1 optional, not in use", "false"]]);
});

it("closes the panel of a folded secret back to its row", async () => {
  await showSecrets();
  toggleFold("Backups");
  const closer = openSecret("BACKUP_DATABASE_URL").querySelector<HTMLElement>(
    "[aria-label=Close]",
  );
  act(() => {
    closer?.click();
  });
  expect(document.activeElement?.id).toBe("secret-BACKUP_DATABASE_URL");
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
  type("segments crm");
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
