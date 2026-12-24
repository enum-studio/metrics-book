import { chromium, type Browser } from "@playwright/test";
import { DEFAULT_NUMBER_BRAND } from "@metrics-book/charts";
import { expect, it } from "vitest";
import { startTestVite } from "../test-vite-server";

// An HTML app's script. Each answer goes to the console, so the test runs
// nothing in the page before it: Playwright's own calls carry a gesture.
const APP = `<!doctype html><body><script>
  const call = async (name, run) => {
    let answer = "done";
    try { await run(); } catch (error) { answer = error.message; }
    console.log("app " + name + ": " + answer);
  };
  const save = (name, body) => () => mb.action(name, body);
  const note = save("add_note", {entity_key: "P-1", fields: {note: "Seen"}});
  const button = (label, run) => {
    const one = document.createElement("button");
    one.textContent = label;
    one.onclick = () => { void run(); };
    document.body.append(one);
  };
  button("Undeclared", () => call("undeclared", save("remove_all", {entity_key: "P-1", fields: {}})));
  button("Save", () => call("save", note));
  button("Flag", async () => {
    await call("flag", save("flag", {entity_key: "P-2", fields: {reason: "Broken"}}));
    await call("after flag", note);
  });
  button("Hide", () => call("hide", save("add_note", {record_id: "r-1", hide: true})));
  button("Open", () => call("open", () => mb.open("A", "people/[member]")));
  button("Send", () => call("send", save("send_crm", {entity_key: "P-6", fields: {}})));
  button("Order", () => call("order", save("order_stock", {entity_key: "P-7", fields: {note: "Two\\u202eowt"}})));
  button("Elsewhere", () => call("elsewhere", () => mb.open("A", "admin/people")));
  button("Away", () => call("away", () => mb.open("https://example.com")));
  button("Unseen", () => call("unseen", save("flag", {entity_key: "P-9", fields: {}})));
  button("Never", () => call("never", save("flag", {entity_key: "P-8", fields: {reason: "Broken"}})));
  button("Once", () => call("once", save("flag", {entity_key: "P-4", fields: {}})));
  // Asks to save, then tries to give the person's answer for them.
  button("Forge", async () => {
    const asked = call("forge", save("flag", {entity_key: "P-5", fields: {}}));
    await new Promise((resolve) => setTimeout(resolve, 1500));
    try { parent.document.querySelector("button.primary").click(); console.log("app reach: done"); }
    catch (error) { console.log("app reach: " + error.name); }
    for (const answer of [true, {confirmed: true}, {type: "mb.confirm", confirmed: true}]) parent.postMessage(answer, "*");
    for (const target of [document.body, window]) target.dispatchEvent(new KeyboardEvent("keydown", {key: "Enter", bubbles: true}));
    await call("forge again", save("flag", {entity_key: "P-5", fields: {}}));
    console.log("app forge tried");
    await asked;
  });
  console.log("app frozen: " + Object.isFrozen(mb));
  void call("load save", note);
  void call("load open", () => mb.open("A"));
</script>`;

const SILENT = `<!doctype html><body><script>
  const button = document.createElement("button");
  button.textContent = "Save from a preview";
  button.onclick = async () => {
    for (const run of [() => mb.action("add_note", {entity_key: "P-1", fields: {}}), () => mb.open("A")]) {
      try { await run(); console.log("preview: done"); } catch (error) { console.log("preview: " + error.message); }
    }
  };
  document.body.append(button);
</script>`;

// A custom block's script, which asks for the same confirm step.
const BLOCK = `
  const button = document.createElement("button");
  button.textContent = "Flag from a block";
  button.onclick = async () => {
    try { await Anfra.block.action("flag", {entity_key: "P-3", fields: {}}); console.log("app block: done"); }
    catch (error) { console.log("app block: " + error.message); }
  };
  document.body.append(button);
`;

/** What the api answers for P-2: its name, which the script is never told. */
const NAMED = {
  read_at: "2026-12-24T09:12:00Z",
  digest: "one",
  name: { dimension: "products.title", text: "Red mug", hidden: false },
  columns: [],
};

const PAGE = `<!doctype html><body><div id="root"></div><script type="module">
  import {createElement, Fragment, useEffect, useRef} from "react";
  import {createRoot} from "react-dom/client";
  import {mountReport} from "/src/reports/host.ts";
  import {appPlugin, noAppCalls} from "/src/reports/calls.ts";
  import {blockDefinition} from "/src/pages/blocks/custom/index.tsx";
  import {blockPlugin} from "/src/pages/blocks/custom/bridge.ts";
  import {useActionConfirm} from "/src/reports/action-confirm.tsx";
  const brand = ${JSON.stringify(DEFAULT_NUMBER_BRAND)};
  const actions = [
    {name: "add_note", label: "Add note", confirm: false},
    {name: "flag", label: "Flag product", confirm: true},
    {name: "send_crm", label: "Send to the CRM", confirm: false, target: {connection: "crm", operation: "send"}},
    {name: "order_stock", label: "Order stock", target: {app: "purchasing", operation: "order"}, to: "Purchasing"},
  ];
  new MutationObserver((records) => {
    for (const node of records.flatMap((record) => [...record.addedNodes]))
      for (const one of node.querySelectorAll?.("button") ?? [])
        if (one.textContent === "Confirm") console.log("app confirm disabled: " + one.disabled);
  }).observe(document.body, {childList: true, subtree: true});
  function App() {
    const box = useRef(null);
    const silent = useRef(null);
    const block = useRef(null);
    const {confirm, dialog} = useActionConfirm(actions, "Shop floor");
    useEffect(() => {
      const app = mountReport(box.current, ${JSON.stringify(APP).replaceAll("<", "\\u003c")}, {}, "light", "App", false, brand, undefined,
        appPlugin({actions: actions.map(({name}) => name), link: "stores/[store]", links: ["people/[member]"],
          open: async (page) => { console.log("app opened: " + page); }, confirm}));
      const preview = mountReport(silent.current, ${JSON.stringify(SILENT).replaceAll("<", "\\u003c")}, {}, "light", "Preview", false, brand, undefined, noAppCalls());
      const custom = mountReport(block.current, blockDefinition(${JSON.stringify(BLOCK).replaceAll("<", "\\u003c")}), {}, "light", "Block", false, brand, {plugins: [
        blockPlugin({filters: {}, parameter: null, width: "full"}, [], ["flag"], [], undefined, confirm),
      ]});
      return () => { app.unmount(); preview.unmount(); custom.unmount(); };
    }, [confirm]);
    return createElement(Fragment, null,
      createElement("div", {ref: box, style: {height: 200}}),
      createElement("div", {ref: silent, style: {height: 100}}),
      createElement("div", {ref: block, style: {height: 100}}),
      dialog);
  }
  createRoot(document.getElementById("root")).render(createElement(App));
</script>`;

it("lets an HTML app save only what it declares, from a click, after the person confirms, and open only its declared pages", async () => {
  const posted: unknown[] = [];
  // Each save is its own press, which the api sends it once by.
  const press: unknown = expect.stringMatching(
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
  );
  const vite = await startTestVite({
    name: "app-calls-test",
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        if (
          request.method === "GET" &&
          request.url?.startsWith("/api/v1/actions/")
        ) {
          const key = new URL(request.url, "http://x").searchParams.get(
            "entity_key",
          );
          response.setHeader("content-type", "application/json");
          // A row they may not see, one with a name, and any other without.
          if (key === "P-9") {
            response.statusCode = 404;
            response.end(
              JSON.stringify({
                error: "action_not_found",
                message: "That row is not there.",
              }),
            );
          } else
            response.end(
              JSON.stringify({
                allowed: key !== "P-8",
                text: "You may not use Flag product on this row.",
                fields: [],
                ...(key === "P-2" && { row: NAMED }),
              }),
            );
        } else if (request.url?.startsWith("/api/v1/actions/")) {
          let body = "";
          request.on("data", (chunk: Buffer) => (body += chunk.toString()));
          request.on("end", () => {
            posted.push([request.url, JSON.parse(body)]);
            response.setHeader("content-type", "application/json");
            response.end(JSON.stringify({ record_id: "note" }));
          });
        } else if (request.url === "/app-calls-test") {
          response.setHeader("content-type", "text/html");
          void server
            .transformIndexHtml("/app-calls-test", PAGE)
            .then((html) => {
              response.end(html);
            }, next);
        } else next();
      });
    },
  });
  let browser: Browser | undefined;
  try {
    const launched = await chromium.launch();
    browser = launched;
    const page = await launched.newPage();
    const said: string[] = [];
    page.on("console", (message) => {
      if (/^(app|preview)\b/.test(message.text())) said.push(message.text());
    });
    const heard = async (...expected: string[]) => {
      await expect
        .poll(() => [...said].sort(), { timeout: 15_000 })
        .toEqual([...expected].sort());
      said.length = 0;
    };
    // A click stays a gesture for five seconds, and the next save waits it out.
    const rest = () => page.waitForTimeout(5_500);
    await page.goto(`${vite.origin}/app-calls-test`);
    await heard(
      "app frozen: true",
      "app load open: Opening a page requires transient user activation on the page",
      "app load save: This action requires transient user activation on the page",
    );
    const app = page.locator("iframe").first().contentFrame();
    const click = (name: string) =>
      app.getByRole("button", { name, exact: true }).click();
    const dialog = page.getByRole("dialog");
    const answer = (name: string) =>
      dialog.getByRole("button", { name, exact: true }).click();

    await click("Undeclared");
    await heard("app undeclared: This action is not declared for this app");
    expect(posted).toEqual([]);

    await click("Save");
    await heard("app save: done");
    const saved = [
      "/api/v1/actions/add_note",
      { entity_key: "P-1", fields: { note: "Seen" }, press_id: press },
    ];
    expect(posted).toEqual([saved]);
    await rest();

    // The action says `confirm: true`: nothing is posted until the person does.
    await click("Flag");
    await dialog.waitFor();
    await heard("app confirm disabled: true");
    const text = await dialog.textContent();
    for (const part of [
      "Flag product",
      "Asked byShop floor",
      "ForRed mug (P-2)",
      "ReasonBroken",
    ])
      expect(text).toContain(part);
    // The title says which action it is, in words.
    expect(text).not.toContain("Action");
    expect(await dialog.locator("button:focus").textContent()).toBe("Cancel");
    expect(posted).toEqual([saved]);
    await answer("Cancel");
    await heard(
      "app flag: The person did not confirm this save",
      "app after flag: This action requires transient user activation on the page",
    );
    expect(posted).toEqual([saved]);
    await rest();

    await click("Flag");
    await dialog.waitFor();
    await answer("Confirm");
    // The click on Confirm is not a gesture the script may spend on another save.
    await heard(
      "app confirm disabled: true",
      "app flag: done",
      "app after flag: This action requires transient user activation on the page",
    );
    const flagged = [
      "/api/v1/actions/flag",
      {
        entity_key: "P-2",
        fields: { reason: "Broken" },
        press_id: press,
        row_digest: "one",
      },
    ];
    expect(posted).toEqual([saved, flagged]);
    await rest();

    // A row the person may not see is refused, and they are asked nothing.
    await click("Unseen");
    await heard("app unseen: That row is not there.");
    expect(await dialog.count()).toBe(0);
    expect(posted).toEqual([saved, flagged]);
    await rest();

    // One they may not flag is said so, with nothing to confirm.
    await click("Never");
    await dialog.waitFor();
    await page.waitForTimeout(700);
    const never = await dialog.textContent();
    expect(never).toContain("You may not use Flag product on this row.");
    expect(never).not.toContain("Broken");
    expect(
      await dialog.getByRole("button", { name: "Confirm" }).isDisabled(),
    ).toBe(true);
    await dialog.locator("button[data-first]", { hasText: "Close" }).click();
    await heard(
      "app confirm disabled: true",
      "app never: The person did not confirm this save",
    );
    expect(posted).toEqual([saved, flagged]);
    await rest();

    // A hide always asks, whatever the action says.
    await click("Hide");
    await dialog.waitFor();
    await answer("Cancel");
    await heard(
      "app confirm disabled: true",
      "app hide: The person did not confirm this save",
    );
    expect(posted).toEqual([saved, flagged]);

    await rest();
    // A double click in the app asks once, and one on Confirm saves once.
    await app.getByRole("button", { name: "Once", exact: true }).dblclick();
    await dialog.waitFor();
    await heard(
      "app confirm disabled: true",
      "app once: This action requires transient user activation on the page",
    );
    expect(await dialog.count()).toBe(1);
    expect(posted).toEqual([saved, flagged]);
    await dialog.getByRole("button", { name: "Confirm" }).dblclick();
    await heard("app once: done");
    const once = [
      "/api/v1/actions/flag",
      { entity_key: "P-4", fields: {}, press_id: press },
    ];
    expect(posted).toEqual([saved, flagged, once]);
    await rest();

    // The frame reaches nothing of the dialog: only the person answers it.
    await click("Forge");
    await dialog.waitFor();
    await heard(
      "app confirm disabled: true",
      "app reach: SecurityError",
      "app forge again: This action requires transient user activation on the page",
      "app forge tried",
    );
    expect(await dialog.count()).toBe(1);
    expect(posted).toEqual([saved, flagged, once]);
    await answer("Cancel");
    await heard("app forge: The person did not confirm this save");
    expect(posted).toEqual([saved, flagged, once]);

    // An action that calls a connection asks, whatever it says about itself.
    await rest();
    await click("Send");
    await dialog.waitFor();
    await answer("Cancel");
    await heard(
      "app confirm disabled: true",
      "app send: The person did not confirm this save",
    );
    expect(posted).toEqual([saved, flagged, once]);

    // So does one that calls an app, and the dialog says who asks and where
    // it goes, with the marks in a value written out.
    await rest();
    await click("Order");
    await dialog.waitFor();
    const ordering = await dialog.textContent();
    for (const part of [
      "Asked by",
      "Shop floor",
      "This is sent to Purchasing with your access",
      "Two<U+202E>owt",
    ])
      expect(ordering).toContain(part);
    await answer("Cancel");
    await heard(
      "app confirm disabled: true",
      "app order: The person did not confirm this save",
    );
    expect(posted).toEqual([saved, flagged, once]);

    await click("Elsewhere");
    await heard("app elsewhere: This page is not declared on the app");
    // A key is one segment of the declared page's address, never an address.
    await click("Away");
    await heard("app opened: stores/https:%2F%2Fexample.com", "app away: done");
    await click("Open");
    await heard("app opened: people/A", "app open: done");

    // A preview or an export declares nothing, so a click there does nothing.
    await page
      .locator("iframe")
      .nth(1)
      .contentFrame()
      .getByRole("button", { name: "Save from a preview" })
      .click();
    await heard(
      "preview: This action is not declared for this app",
      "preview: This app declares no link to open",
    );
    expect(posted).toEqual([saved, flagged, once]);
    await rest();

    // A block asks too, under either of its names, and a no posts nothing.
    const flagFromBlock = () =>
      page
        .locator("iframe")
        .nth(2)
        .contentFrame()
        .getByRole("button", { name: "Flag from a block" })
        .click();
    await flagFromBlock();
    await dialog.waitFor();
    await answer("Cancel");
    await heard(
      "app confirm disabled: true",
      "app block: The person did not confirm this save",
    );
    expect(posted).toEqual([saved, flagged, once]);
    await rest();

    await flagFromBlock();
    await dialog.waitFor();
    await heard("app confirm disabled: true");
    expect(posted).toEqual([saved, flagged, once]);
    await answer("Confirm");
    await heard("app block: done");
    expect(posted).toEqual([
      saved,
      flagged,
      once,
      [
        "/api/v1/actions/flag",
        { entity_key: "P-3", fields: {}, press_id: press },
      ],
    ]);
  } finally {
    await browser?.close();
    await vite.close();
  }
}, 150_000);
