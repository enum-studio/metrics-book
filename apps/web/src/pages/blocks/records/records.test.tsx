import type * as apiClient from "../../../api/client";
import { notifyManager, type QueryClient } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { pageQuery, type Page } from "../../data";
import { close, openAt, PAGE } from "../../test-open";
import { recordsQuery, historyQuery } from "./data";
import { ACTION, record } from "./fixtures";
import { LongText } from "./long-text";

vi.mock("../../../api/client", async (original) => {
  const module = await original<typeof apiClient>();
  return {
    ...module,
    api: module.createApi({
      baseUrl: "http://api.test",
      fetch: (request) => fetch(request),
    }),
  };
});
afterEach(() => {
  close();
  vi.unstubAllGlobals();
});
HTMLDialogElement.prototype.showModal = function () {
  this.open = true;
};
const show = (change?: (client: QueryClient) => void, action = ACTION) =>
  openAt("/pages/sales/overview", (client) => {
    client.setQueryData(pageQuery(PAGE.path).queryKey, {
      ...PAGE,
      actions: [action],
      record_types: [
        { name: "note", entity: "shop.id", fields: action.fields },
      ],
      parameter: { name: "partner", dimension: "shop.id", value: "a" },
      sections: [{ blocks: [{ records: { type: "note", history: true } }] }],
    });
    client.setQueryData(recordsQuery("note", ["a"], "person:viewer").queryKey, {
      records: [
        record("old", "2026-11-01", "Older"),
        record("new", "2026-11-20", "Newest"),
      ],
    });
    client.setQueryData(historyQuery("note", "new", "person:viewer").queryKey, {
      records: [
        record("new", "2026-11-19", "Hidden version", true),
        { ...record("new", "2026-11-20", "Latest version"), version: 2 },
      ],
    });
    client.setQueryData(historyQuery("note", "old", "person:viewer").queryKey, {
      records: [],
    });
    change?.(client);
  });
const noLimits = () =>
  Response.json({
    action: "add_note",
    allowed: true,
    limits: [],
    more_rules: false,
    fields: [],
    presses_left: null,
    text: "You may run add_note.",
  });
const click = async (text: string) => {
  // The header's own Save button is not one of the record's.
  const button = [
    ...document.querySelectorAll<HTMLButtonElement>(
      "button:not([data-resource-meta] *)",
    ),
  ].find((each) => each.textContent === text);
  if (!button) throw new Error(`Missing ${text}`);
  await act(async () => {
    button.click();
    await new Promise<void>((resolve) => {
      notifyManager.schedule(resolve);
    });
  });
};
// The panel's own button carries the action's label, as its opener does.
const submit = async (text: string) => {
  const button = document.querySelector<HTMLButtonElement>(
    "dialog button[type=submit]",
  );
  expect(button?.textContent).toBe(text);
  await act(async () => {
    button?.click();
    await new Promise<void>((resolve) => {
      notifyManager.schedule(resolve);
    });
  });
};
const typeText = async (
  box: HTMLInputElement | HTMLTextAreaElement,
  value: string,
) => {
  await act(async () => {
    const prototype =
      box instanceof HTMLInputElement
        ? HTMLInputElement.prototype
        : HTMLTextAreaElement.prototype;
    Object.getOwnPropertyDescriptor(prototype, "value")?.set?.call(box, value);
    box.dispatchEvent(new Event("input", { bubbles: true }));
    await Promise.resolve();
  });
};
it("shows current records newest first with author, time and hidden history", async () => {
  await show();
  expect(
    [...document.querySelectorAll("[data-record] > p")].map(
      (each) => each.textContent,
    ),
  ).toEqual(["Newest", "Older"]);
  expect(document.querySelector("time")?.getAttribute("dateTime")).toBe(
    "2026-11-20",
  );
  expect(document.querySelector("time")?.textContent).toBe(
    "20 Nov 2026, 00:00",
  );
  expect(document.body.textContent).toContain("Viewer");
  expect(document.body.textContent).toContain("Hidden version");
  expect(document.body.textContent).toContain("Hidden");
  expect(
    document.querySelector("[data-record] ol li:first-child")?.textContent,
  ).toContain("Version 2");
  expect(
    document.querySelector("[data-record] ol li:last-child")?.textContent,
  ).toContain("Version 1");
});
it("opens the action drawer with every field type and asks once before writing", async () => {
  await show();
  await click("Add note");
  expect(document.querySelector("dialog")).not.toBeNull();
  expect(document.querySelector("dialog h2")?.textContent).toBe("Add note · a");
  expect(
    [...document.querySelectorAll("dialog [data-record] > p")].map(
      (each) => each.textContent,
    ),
  ).toEqual(["Newest", "Older"]);
  expect(
    document.querySelector("dialog[aria-label='Add note']")?.textContent,
  ).toContain("Viewer");
  expect(
    document.querySelector("dialog[aria-label='Add note'] time")?.textContent,
  ).toBe("20 Nov 2026, 00:00");
  expect(
    document
      .querySelector("dialog[aria-label='Add note'] details")
      ?.hasAttribute("open"),
  ).toBe(true);
  expect(
    document.querySelector("dialog[aria-label='Add note']")?.textContent,
  ).toContain("Hidden version");
  for (const type of ["text", "number", "date", "checkbox"])
    expect(document.querySelector(`input[type=${type}]`)).not.toBeNull();
  expect(document.querySelector("input[name=owner]")).not.toBeNull();
  expect(document.querySelector("textarea[name=text]")).not.toBeNull();
  expect(document.querySelector("select option[value=open]")).not.toBeNull();
  await submit("Add note");
  expect(document.body.textContent).toContain("Confirm Add note");
});
it("counts Unicode characters near the limit and keeps overlong input until it is corrected", async () => {
  const full = "📝".repeat(198) + "\n📝";
  await show(
    (client) => {
      client.setQueryData(
        recordsQuery("note", ["a"], "person:viewer").queryKey,
        {
          records: [record("new", "2026-11-20", full.replace("\n", "\r\n"))],
        },
      );
    },
    { ...ACTION, fields: [{ name: "text", type: "text", min: 2, max: 200 }] },
  );
  await click("Edit");
  const box = document.querySelector<HTMLTextAreaElement>("dialog textarea");
  if (!box) throw new Error("Missing the text box");
  const count = () =>
    document.getElementById(box.getAttribute("aria-describedby") ?? "")
      ?.textContent;
  const said = () =>
    document.querySelector("dialog [aria-live='polite']")?.textContent;
  const type = (value: string) => typeText(box, value);
  expect(count()).toBe("0 characters left");
  expect(box.form?.checkValidity()).toBe(true);
  await type("📝");
  expect(box.validity.customError).toBe(true);
  await type("");
  expect(box.form?.checkValidity()).toBe(true);
  await type("x".repeat(100));
  expect(count()).toBe("");
  await type("x".repeat(160));
  expect(count()).toBe("40 characters left");
  // Said once per mark, not on every character.
  expect(said()).toBe("40 characters left or fewer");
  await type("x".repeat(170));
  expect(said()).toBe("40 characters left or fewer");
  await type("📝".repeat(199));
  expect(count()).toBe("1 character left");
  expect(said()).toBe("20 characters left or fewer");
  await type(full + "📝");
  expect(count()).toBe("1 character over the limit");
  expect(said()).toBe("Over the character limit");
  expect(box.getAttribute("aria-invalid")).toBe("true");
  expect(box.value).toBe(full + "📝");
  expect(box.validity.customError).toBe(true);
  await click("Save");
  expect(document.body.textContent).not.toContain("Confirm Edit record");
  await type(full.replace("\n", "\r\n"));
  expect(box.value).toBe(full);
  expect(count()).toBe("0 characters left");
  expect(box.form?.checkValidity()).toBe(true);
  expect(box.hasAttribute("maxlength")).toBe(false);
  await click("Save");
  expect(document.body.textContent).toContain("Confirm Edit record");
});
it.each([
  // A mark is spoken only inside the part of the limit where the count shows.
  { max: 10, typed: 0, spoken: "" },
  { max: 10, typed: 8, spoken: "2 characters left or fewer" },
  { max: 5, typed: 4, spoken: "1 character left or fewer" },
  { max: 10, typed: 10, spoken: "No characters left" },
  { max: 50, typed: 30, spoken: "" },
  { max: 50, typed: 40, spoken: "10 characters left or fewer" },
  { max: 200, typed: 180, spoken: "20 characters left or fewer" },
])(
  "speaks no mark a limit of $max has not reached, at $typed typed",
  async ({ max, typed, spoken }) => {
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    await act(async () => {
      root.render(
        <LongText
          field={{ name: "text", type: "text", max }}
          defaultValue={"x".repeat(typed)}
        />,
      );
      await Promise.resolve();
    });
    expect(host.querySelector("[aria-live='polite']")?.textContent).toBe(
      spoken,
    );
    act(() => {
      root.unmount();
    });
    host.remove();
  },
);
it("validates a single-line field through 120 Unicode characters", async () => {
  const full = "𐐀".repeat(120);
  await show(
    (client) => {
      client.setQueryData(
        recordsQuery("note", ["a"], "person:viewer").queryKey,
        {
          records: [record("new", "2026-11-20", full + "a")],
        },
      );
    },
    { ...ACTION, fields: [{ name: "text", type: "text", min: 2, max: 120 }] },
  );
  await click("Edit");
  const box = document.querySelector<HTMLInputElement>(
    "dialog input[name=text]",
  );
  if (!box) throw new Error("Missing the single-line text field");
  expect(box.value).toBe(full + "a");
  expect(box.validity.customError).toBe(true);
  expect(box.hasAttribute("maxlength")).toBe(false);
  await click("Save");
  expect(document.body.textContent).not.toContain("Confirm Edit record");
  await typeText(box, "𐐀");
  expect(box.validity.customError).toBe(true);
  await typeText(box, full);
  expect(box.form?.checkValidity()).toBe(true);
  await click("Save");
  expect(document.body.textContent).toContain("Confirm Edit record");
});
it("names no one the api did not name", async () => {
  await show((client) => {
    client.setQueryData(recordsQuery("note", ["a"], "person:viewer").queryKey, {
      records: [
        { ...record("new", "2026-11-20", "Newest"), author_name: null },
      ],
    });
  });
  const article = document.querySelector("[data-record] > div");
  expect(article?.textContent).toContain("Someone ·");
  expect(article?.textContent).not.toContain("viewer_id");
});
it("returns focus to the button that opened the drawer when it closes", async () => {
  await show();
  const opener = [...document.querySelectorAll("button")].find(
    (each) => each.textContent === "Add note",
  );
  opener?.focus();
  await click("Add note");
  expect(
    document.querySelector("dialog[aria-label='Add note']"),
  ).not.toBeNull();
  await act(async () => {
    document
      .querySelector<HTMLButtonElement>(
        "dialog[aria-label='Add note'] [aria-label='Close']",
      )
      ?.click();
    await Promise.resolve();
  });
  expect(document.querySelector("dialog[aria-label='Add note']")).toBeNull();
  expect(document.activeElement).toBe(opener);
});
it.each(["done", "refused"])(
  "shows %s from the action endpoint",
  async (answer) => {
    const requests: Request[] = [];
    vi.stubGlobal("fetch", (request: Request) => {
      // The page records the visit for the home's Recent once it settles.
      if (new URL(request.url).pathname === "/api/v1/me/recents")
        return Promise.resolve(Response.json({ recorded: true }));
      if (new URL(request.url).pathname === "/api/auth/impersonation/context")
        return Promise.resolve(Response.json(null));
      if (new URL(request.url).pathname === "/api/v1/actions/add_note")
        if (request.method === "GET") return Promise.resolve(noLimits());
      if (request.method === "GET")
        return Promise.resolve(
          Response.json({
            records: [record("new", "2026-11-24", "Saved note")],
          }),
        );
      requests.push(request);
      return Promise.resolve(
        answer === "done"
          ? Response.json({ status: "done", record: { id: "new", version: 2 } })
          : Response.json(
              {
                error: "records.field_invalid",
                message: "Text refused",
                field: "text",
                suggestion: "Use fewer words",
              },
              { status: 400 },
            ),
      );
    });
    const { client } = await show();
    await click("Add note");
    await submit("Add note");
    await click("Confirm Add note");
    await act(async () => {
      await vi.waitFor(() => {
        expect(client.getMutationCache().getAll()[0]?.state.status).toBe(
          answer === "done" ? "success" : "error",
        );
      });
      await new Promise<void>((resolve) => {
        notifyManager.schedule(resolve);
      });
    });
    expect(requests[0]?.url).toBe("http://api.test/api/v1/actions/add_note");
    expect(await requests[0]?.json()).toEqual({
      entity_key: "a",
      fields: { done: false },
    });
    expect(document.body.textContent).toContain(
      answer === "done" ? "Done" : "Use fewer words",
    );
    if (answer === "done")
      expect(document.body.textContent).toContain("Saved note");
  },
);
it("omits the add form when the API offers no action", async () => {
  const { client } = await show();
  expect(document.querySelector("[data-record]")).not.toBeNull();
  await act(async () => {
    client.setQueryData<Page>(
      pageQuery(PAGE.path).queryKey,
      (page) => page && { ...page, actions: [] },
    );
    await new Promise<void>((resolve) => {
      notifyManager.schedule(resolve);
    });
  });
  await vi.waitFor(() => {
    expect(document.body.textContent).not.toContain("Add note");
    expect(
      [...document.querySelectorAll("button")].some(
        (button) =>
          button.textContent === "Edit" || button.textContent === "Hide",
      ),
    ).toBe(false);
  });
});

it.each(["Edit", "Hide"])(
  "%s writes a version of the selected record through its declared action",
  async (operation) => {
    const requests: Request[] = [];
    vi.stubGlobal("fetch", (request: Request) => {
      // The page records the visit for the home's Recent once it settles.
      if (new URL(request.url).pathname === "/api/v1/me/recents")
        return Promise.resolve(Response.json({ recorded: true }));
      if (new URL(request.url).pathname === "/api/auth/impersonation/context")
        return Promise.resolve(Response.json(null));
      if (new URL(request.url).pathname === "/api/v1/actions/add_note")
        if (request.method === "GET") return Promise.resolve(noLimits());
      if (request.method === "GET")
        return Promise.resolve(
          Response.json({
            records:
              operation === "Hide"
                ? []
                : [{ ...record("new", "2026-11-25", "Changed"), version: 2 }],
          }),
        );
      requests.push(request);
      return Promise.resolve(
        Response.json({ status: "done", record: { id: "new", version: 2 } }),
      );
    });
    const { client } = await show();
    await click(operation);
    if (operation === "Edit") {
      const box = document.querySelector<HTMLTextAreaElement>(
        'dialog textarea[name="text"]',
      );
      expect(box?.value).toBe("Newest");
      if (box === null) throw new Error("Text box missing");
      box.value = "Changed";
    }
    await click(operation === "Hide" ? "Hide record" : "Save");
    expect(requests).toHaveLength(0);
    await click(
      `Confirm ${operation === "Hide" ? "Hide record" : "Edit record"}`,
    );
    await act(async () => {
      await vi.waitFor(() => {
        expect(client.isMutating()).toBe(0);
      });
      await new Promise<void>((resolve) => {
        notifyManager.schedule(resolve);
      });
    });
    expect(requests).toHaveLength(1);
    expect(requests[0]?.url).toBe("http://api.test/api/v1/actions/add_note");
    expect(await requests[0]?.json()).toEqual(
      operation === "Hide"
        ? { record_id: "new", hide: true }
        : { record_id: "new", fields: { text: "Changed", done: false } },
    );
    expect(document.body.textContent).toContain("Done");
  },
);
