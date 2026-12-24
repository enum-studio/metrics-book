import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import type * as apiClient from "../../../api/client";
import { pageQuery, shellQuery } from "../../data";
import { pageFilters } from "../../filters";
import { close, openAt, PAGE, SHELL, TODAY } from "../../test-open";
import type * as bridge from "../custom/bridge";
import { blockPlugin } from "../custom/bridge";
import type { Action } from "../records/data";
import { tableQuery } from "./data";
import { ANSWER, APP, APPROVE, ENTITY, INPUTS } from "./row-press.fixture";

// An address of its own, so a request is made and can be seen.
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
vi.mock("../custom/bridge", async (original) => {
  const module = await original<typeof bridge>();
  return { ...module, blockPlugin: vi.fn(module.blockPlugin) };
});

/** An action of the same page that a block's script may run. */
const NOTIFY: Action = {
  name: "notify_team",
  label: "Notify team",
  roles: [],
  entity: ENTITY,
  fields: [],
  target: { connection: "chat", operation: "post" },
};
const CUSTOM = {
  code: { text: "" },
  datasets: [],
  // The last is one the page does not offer this person.
  actions: [NOTIFY.name, APPROVE.name, "close_order"],
};
const DRAWN = {
  ...INPUTS,
  draw: "bars",
  code: { text: "draw(Anfra.block);" },
};

afterEach(() => {
  close();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(navigator, "userActivation");
});

type Handler = (
  request: unknown,
  context: { signal: AbortSignal },
) => Promise<unknown>;

/** What each block's script was last given, by the block's name. */
const scripts = () =>
  new Map(
    vi.mocked(blockPlugin).mock.calls.map((call, at) => [
      call[0].inputs?.["block"],
      {
        actions: call[2],
        offered: call[6]?.offered,
        plugin: vi.mocked(blockPlugin).mock.results[at]?.value as ReturnType<
          typeof blockPlugin
        >,
      },
    ]),
  );

it("gives no block's script an action on an app's operation, which the table's row still offers", async () => {
  // No press stands, so a name that passes the list stops at the next check.
  Object.defineProperty(navigator, "userActivation", {
    configurable: true,
    value: { isActive: false },
  });
  const sent: string[] = [];
  vi.stubGlobal("fetch", (request: Request) => {
    sent.push(`${request.method} ${new URL(request.url).pathname}`);
    return Promise.resolve(Response.json({}, { status: 404 }));
  });
  await openAt("/pages/sales/overview", (client) => {
    const filters = pageFilters(
      SHELL.filters,
      {},
      { today: TODAY, weekStarts: "monday", shown: PAGE.filters },
    );
    client.setQueryDefaults(["pages", "custom-data"], { enabled: true });
    client.setQueryData(shellQuery.queryKey, { ...SHELL, apps: [APP] });
    client.setQueryData(pageQuery(PAGE.path).queryKey, {
      ...PAGE,
      actions: [APPROVE, NOTIFY],
      sections: [
        { blocks: [{ table: INPUTS }] },
        { blocks: [{ custom: CUSTOM }] },
        { blocks: [{ table: DRAWN }] },
      ],
    });
    for (const inputs of [INPUTS, { ...DRAWN, block: "table" }])
      client.setQueryData(
        tableQuery(inputs, filters, null, undefined, "person:viewer").queryKey,
        ANSWER,
      );
  });
  await vi.waitFor(() => {
    expect(document.querySelectorAll("iframe")).toHaveLength(2);
  });
  await act(() => {
    for (const frame of document.querySelectorAll("iframe")) {
      // jsdom loads nothing into a frame, so its document gets a body here.
      const doc = frame.contentDocument;
      if (doc === null) throw new Error("Host document missing");
      const html = doc.createElement("html");
      html.append(doc.createElement("head"), doc.createElement("body"));
      doc.replaceChildren(html);
      frame.dispatchEvent(new Event("load"));
    }
    return Promise.resolve();
  });
  await vi.waitFor(() => {
    expect([...scripts().keys()].sort()).toEqual(["custom", "table"]);
  });
  for (const { actions, offered, plugin } of scripts().values()) {
    expect(actions).toEqual([NOTIFY.name]);
    expect(offered).toEqual([NOTIFY.name]);
    const run = (
      plugin.host?.calls?.["action"] as unknown as { handler: Handler }
    ).handler;
    const press = (name: string) =>
      run(
        { name, body: { entity_key: "PO-9", fields: {} } },
        { signal: new AbortController().signal },
      );
    await expect(press(APPROVE.name)).rejects.toThrow(
      "This action is not declared on the page",
    );
    // The name it was given passes that check and stops at the next one.
    await expect(press(NOTIFY.name)).rejects.toThrow("user activation");
  }
  expect(
    [...document.querySelectorAll("[data-block=table] button")].filter(
      ({ textContent }) => textContent === APPROVE.label,
    ),
  ).toHaveLength(1);
  // Opening the page notes the visit; no script and no row posted anything.
  expect(
    sent.filter(
      (each) => !each.startsWith("GET ") && each !== "POST /api/v1/me/recents",
    ),
  ).toEqual([]);
});
