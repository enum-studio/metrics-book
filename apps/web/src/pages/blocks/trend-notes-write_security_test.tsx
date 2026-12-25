import { notifyManager, type QueryClient } from "@tanstack/react-query";
import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { meQuery } from "../../shell/theme";
import { viewingQuery } from "../../shell/viewing";
import { pageQuery, type Page } from "../data";
import { pageFilters } from "../filters";
import { close, openAt, PAGE, SHELL, TODAY } from "../test-open";
import { trendQuery, type Annotation } from "./data";
import { trendNotesQuery } from "./trend";

vi.mock("../../charts/line", () => ({
  LineView: () => <div data-line />,
}));

vi.mock("../../api/client", async (importOriginal) => {
  type ClientModule = typeof import("../../api/client");
  const original = await importOriginal<ClientModule>();
  return {
    ...original,
    api: original.createApi({
      baseUrl: "http://api.test",
      fetch: (request) => fetch(request),
    }),
  };
});

HTMLDialogElement.prototype.showModal = function () {
  this.open = true;
};
afterEach(() => {
  close();
  vi.unstubAllGlobals();
});

const SALES = { metric: "net_sales", dataset: "shop" };
const FILTERS = pageFilters(
  SHELL.filters,
  {},
  { today: TODAY, weekStarts: "monday" },
);
const FILTERS_DK = pageFilters(
  SHELL.filters,
  { country: "DK" },
  { today: TODAY, weekStarts: "monday" },
);
const TREND = {
  data: { current: { points: [], columns: [], rows: [] }, previous: null },
  label: "Net sales",
  format: null,
  direction: null,
  current: [
    { date: "2026-11-01", value: 1 },
    { date: "2026-11-08", value: 2 },
  ],
  previous: [],
};
/** One list for the action and its record type, which has no row field. */
const FIELDS: NonNullable<Page["record_types"]>[number]["fields"] = [
  { name: "text", type: "text", required: true, min: 1, max: 280 },
];
const ACTION: NonNullable<Page["actions"]>[number] = {
  name: "add_annotation",
  label: "Add annotation",
  entity: "shop.id",
  fields: FIELDS,
  target: { records: "annotation" },
  roles: ["admin"],
};
const TYPE: NonNullable<Page["record_types"]>[number] = {
  name: "annotation",
  fields: FIELDS,
  attach: { metrics: "any", date: "range", narrow_by: ["partners.country"] },
};
const note = (id: string, author: string, text: string): Annotation => ({
  id,
  author,
  author_name: author === "viewer" ? "Sam Reyes" : null,
  text,
  fields: { text },
  date: "2026-11-05",
  to: null,
  narrow: {},
});
const NOTES = [
  note("mine", "viewer", "My note"),
  note("theirs", "ada", "Hers"),
];

const show = (
  page: Partial<Page>,
  inputs: Record<string, unknown> = {},
  seed: (client: QueryClient) => void = () => undefined,
  /** The page is filtered to one country, as a link to it can leave it. */
  country = false,
) => {
  const filters = country ? FILTERS_DK : FILTERS;
  return openAt(
    `/pages/sales/overview${country ? "?country=DK" : ""}`,
    (client) => {
      client.setQueryData(pageQuery(PAGE.path).queryKey, {
        ...PAGE,
        ...page,
        sections: [{ blocks: [{ trend: { metrics: [SALES], ...inputs } }] }],
      });
      client.setQueryData(
        trendQuery(SALES, filters, null, "day", true).queryKey,
        TREND,
      );
      client.setQueryData(
        trendNotesQuery(SALES, filters, null, "person:viewer").queryKey,
        NOTES,
      );
      // The shell has asked and nobody is viewed as someone else.
      client.setQueryData(viewingQuery.queryKey, null);
      seed(client);
    },
  );
};

const WRITER = { actions: [ACTION], record_types: [TYPE] };
const buttons = () =>
  [...document.querySelectorAll<HTMLButtonElement>("[data-trend-notes] button")]
    .map((each) => each.textContent)
    .join("|");

const press = async (button: Element | null | undefined) => {
  if (!(button instanceof HTMLElement)) throw new Error("no button");
  await act(async () => {
    button.click();
    await new Promise<void>((resolve) => {
      notifyManager.schedule(resolve);
    });
  });
};

/** The sheet a button opened; the page holds other dialogs, such as its menu. */
const sheet = (name: string) =>
  document.querySelector(`dialog[aria-label='${name}']`);
const sheetButtons = (name: string) => [
  ...(sheet(name)?.querySelectorAll("button") ?? []),
];

const posted = () => {
  const requests: Request[] = [];
  vi.stubGlobal("fetch", (input: Request) => {
    requests.push(input.clone());
    return Promise.resolve(
      input.url.includes("/actions/")
        ? Response.json({ status: "done", record: { id: "n", version: 1 } })
        : Response.json({
            // The notes read again after a write: the reader's own stays.
            records: [
              {
                id: "mine",
                author: "viewer",
                fields: { text: "My note" },
                from: "2026-11-05",
                to: null,
                narrow: {},
                hidden: false,
              },
            ],
          }),
    );
  });
  return requests;
};

it("offers Add note, and Edit and Hide on the reader's own notes alone, to a reader who may run the annotation action", async () => {
  await show(WRITER);
  expect(buttons()).toBe("Add note|Edit|Hide");
  const mine = document.querySelector("[data-trend-notes] li");
  expect(mine?.textContent).toContain("My note");
  expect(mine?.querySelectorAll("button")).toHaveLength(2);
  // Every note says who wrote it, and "Someone" where the api names nobody.
  const [first, second] = document.querySelectorAll("[data-trend-notes] li");
  expect(first?.textContent).toContain("Sam Reyes");
  expect(second?.textContent).toContain("Someone");
  expect(second?.textContent).not.toContain("ada");
});

it("keeps a note over its limit in the box, marked and unsent", async () => {
  const requests = posted();
  await show(WRITER, {}, undefined, true);
  await press(document.querySelector("[data-add-note]"));
  const text = sheet("Add note")?.querySelector("textarea");
  if (!(text instanceof HTMLTextAreaElement)) throw new Error("no text field");
  await act(async () => {
    Object.getOwnPropertyDescriptor(
      HTMLTextAreaElement.prototype,
      "value",
    )?.set?.call(text, "x".repeat(281));
    text.dispatchEvent(new Event("input", { bubbles: true }));
    await Promise.resolve();
  });
  expect(text.getAttribute("aria-invalid")).toBe("true");
  expect(sheet("Add note")?.textContent).toContain(
    "1 character over the limit",
  );
  expect(sheet("Add note")?.querySelector("[aria-live]")?.textContent).toBe(
    "Over the character limit",
  );
  await press(
    sheetButtons("Add note").find((each) => each.textContent === "Save"),
  );
  expect(text.value).toHaveLength(281);
  expect(requests.filter((each) => each.url.includes("/actions/"))).toEqual([]);
});

it("shows no note control to a reader the page offers no annotation action", async () => {
  await show({ actions: [], record_types: [TYPE] });
  expect(buttons()).toBe("");
  expect(document.querySelector("[data-trend-notes]")?.textContent).toContain(
    "My note",
  );
});

it("shows no note control for an action that writes another record type", async () => {
  await show({
    actions: [{ ...ACTION, target: { records: "order_note" } }],
    record_types: [TYPE],
  });
  expect(buttons()).toBe("");
});

it("shows no note control where the record type does not take this metric or a trend leaves notes off", async () => {
  await show({
    actions: [ACTION],
    record_types: [
      {
        ...TYPE,
        attach: {
          metrics: [{ dataset: "shop", metric: "orders" }],
          date: "range",
          narrow_by: [],
        },
      },
    ],
  });
  expect(buttons()).toBe("");
  close();
  await show(WRITER, { annotations: false });
  expect(document.querySelector("[data-trend-notes]")).toBeNull();
  expect(buttons()).toBe("");
});

it("shows none to the public demo's anonymous visitor", async () => {
  await show(WRITER, {}, (client) => {
    client.setQueryData(meQuery.queryKey, {
      kind: "anonymous",
      id: "anonymous",
      name: "Public demo",
      email: "",
      may_admin: false,
      access_version: "v1",
      theme: "system",
    });
  });
  await vi.waitFor(() => {
    expect(document.querySelector("[data-trend-notes]")).toBeNull();
  });
  expect(buttons()).toBe("");
});

it("shows none while the reader views the page as someone else", async () => {
  await show(WRITER, {}, (client) => {
    client.setQueryData(viewingQuery.queryKey, {
      actor: { id: "admin", name: "Admin", email: "admin@example.test" },
      target: { id: "other", name: "Other", email: "other@example.test" },
      remaining_seconds: 600,
    } as never);
  });
  expect(document.querySelector("[data-trend-notes]")).not.toBeNull();
  expect(buttons()).toBe("");
});

it("shows none until the shell has answered that nobody is viewed as someone else", async () => {
  await show(WRITER, {}, (client) => {
    client.removeQueries({ queryKey: viewingQuery.queryKey });
  });
  expect(document.querySelector("[data-trend-notes]")).not.toBeNull();
  expect(buttons()).toBe("");
});

it("writes a note through the declared action, on the metric, the day and the page's one country", async () => {
  const requests = posted();
  await show(WRITER, {}, undefined, true);
  await press(document.querySelector("[data-add-note]"));
  const dialog = sheet("Add note");
  expect(dialog).not.toBeNull();
  const text = dialog?.querySelector("textarea");
  if (!(text instanceof HTMLTextAreaElement)) throw new Error("no text field");
  text.value = "Campaign ended";
  await press(
    sheetButtons("Add note").find((each) => each.textContent === "Save"),
  );
  await vi.waitFor(() => {
    expect(requests.some((each) => each.url.includes("/actions/"))).toBe(true);
  });
  const write = requests.find((each) => each.url.includes("/actions/"));
  expect(write?.url).toBe("http://api.test/api/v1/actions/add_annotation");
  expect(write?.method).toBe("POST");
  expect(await write?.json()).toEqual({
    attach_metric: "net_sales",
    attach_from: FILTERS_DK.range.end,
    narrow: { "partners.country": "DK" },
    fields: { text: "Campaign ended" },
  });
});

it("leaves the country out of a note when the reader unticks it", async () => {
  const requests = posted();
  await show(WRITER, {}, undefined, true);
  await press(document.querySelector("[data-add-note]"));
  const text = sheet("Add note")?.querySelector("textarea");
  if (!(text instanceof HTMLTextAreaElement)) throw new Error("no text field");
  text.value = "Outage";
  await press(sheet("Add note")?.querySelector("input[type=checkbox]"));
  await press(
    sheetButtons("Add note").find((each) => each.textContent === "Save"),
  );
  await vi.waitFor(() => {
    expect(requests.some((each) => each.url.includes("/actions/"))).toBe(true);
  });
  const body: unknown = await requests
    .find((each) => each.url.includes("/actions/"))
    ?.json();
  expect(body).toEqual({
    attach_metric: "net_sales",
    attach_from: FILTERS_DK.range.end,
    fields: { text: "Outage" },
  });
});

it("edits and hides one's own note by its record id, through the same action", async () => {
  const requests = posted();
  await show(WRITER);
  await press(document.querySelector("[data-note-action=edit]"));
  const text = sheet("Edit note")?.querySelector("textarea");
  if (!(text instanceof HTMLTextAreaElement)) throw new Error("no text field");
  expect(text.value).toBe("My note");
  expect(sheet("Edit note")?.querySelector("input[type=date]")).toBeNull();
  text.value = "My note, corrected";
  await press(
    sheetButtons("Edit note").find((each) => each.textContent === "Save"),
  );
  await vi.waitFor(() => {
    expect(requests.some((each) => each.url.includes("/actions/"))).toBe(true);
  });
  expect(
    await requests.find((each) => each.url.includes("/actions/"))?.json(),
  ).toEqual({ record_id: "mine", fields: { text: "My note, corrected" } });
  await vi.waitFor(() => {
    expect(sheet("Edit note")).toBeNull();
  });
  requests.length = 0;
  await press(document.querySelector("[data-note-action=hide]"));
  const submit = () => sheet("Hide note")?.querySelector("button[type=submit]");
  await press(submit());
  await vi.waitFor(() => {
    expect(requests.some((each) => each.url.includes("/actions/"))).toBe(true);
  });
  expect(
    await requests.find((each) => each.url.includes("/actions/"))?.json(),
  ).toEqual({ record_id: "mine", hide: true });
});
