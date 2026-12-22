import { chromium, type Browser } from "@playwright/test";
import { DEFAULT_NUMBER_BRAND } from "@metrics-book/charts";
import { expect, it } from "vitest";
import { startTestVite } from "../../../test-vite-server";

// Calls at load, then from clicks. Each answer goes to the console, so the
// test runs nothing in the page first: Playwright's own calls carry a gesture.
const SCRIPT = `
  const call = async (name, run) => {
    let answer = "done";
    try { await run(); } catch (error) { answer = error.message; }
    console.log("mb " + name + ": " + answer);
  };
  const note = (name) => () => mb.action(name, {entity_key: "P-1", fields: {}});
  const save = document.createElement("button");
  save.textContent = "Save";
  save.onclick = () => { void call("undeclared", note("remove_all")); void call("save", note("add_note")); };
  const open = document.createElement("button");
  open.textContent = "Open";
  open.onclick = () => { void call("open", () => mb.open("A")); };
  const other = document.createElement("button");
  other.textContent = "Open other";
  other.onclick = () => { void call("other", () => mb.open("A", "admin")); };
  document.body.append(save, open, other);
  console.log("mb frozen: " + Object.isFrozen(mb));
  void call("load save", note("add_note"));
  void call("load open", () => mb.open("A"));
`;

// A script written before the name existed may use it for something of its own.
const OWN = [
  'const mb = 1048576; console.log("own const: " + mb);',
  'let mb = 2; console.log("own let: " + mb);',
  'var mb = 3; console.log("own var: " + mb);',
  'function mb() { return 4; } console.log("own function: " + mb());',
];

it("saves and opens through mb only from a click and only what the block declares, and leaves a script its own mb", async () => {
  const posted: string[] = [];
  const vite = await startTestVite({
    name: "custom-block-mb",
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        if (request.url?.startsWith("/api/v1/actions/")) {
          posted.push(request.url);
          response.setHeader("content-type", "application/json");
          response.end(JSON.stringify({ record_id: "note" }));
        } else if (request.url === "/custom-block-mb") {
          response.setHeader("content-type", "text/html");
          const html = `<!doctype html><body><script type="module">
        import {mountReport} from "/src/reports/host.ts";
        import {blockDefinition} from "/src/pages/blocks/custom/index.tsx";
        import {blockPlugin} from "/src/pages/blocks/custom/bridge.ts";
        const brand = ${JSON.stringify(DEFAULT_NUMBER_BRAND)};
        const mount = (script, open) => {
          const box = document.body.appendChild(document.createElement("div"));
          mountReport(box, blockDefinition(script), {}, "light", "Drawing", false, brand, {plugins:[blockPlugin({filters:{}, parameter:null, width:"full", inputs:{link:"stores/[store]"}}, [], ["add_note"], [], open)]});
        };
        mount(${JSON.stringify(SCRIPT)}, async (page) => { console.log("mb opened: " + page); });
        for (const script of ${JSON.stringify(OWN)}) mount(script);
      </script>`;
          void server
            .transformIndexHtml("/custom-block-mb", html)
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
      if (/^(mb|own) /.test(message.text())) said.push(message.text());
    });
    await page.goto(`${vite.origin}/custom-block-mb`);
    await expect
      .poll(() => [...said].sort())
      .toEqual(
        [
          "mb frozen: true",
          "mb load open: Opening a page requires transient user activation on the page",
          "mb load save: This action requires transient user activation on the page",
          "own const: 1048576",
          "own function: 4",
          "own let: 2",
          "own var: 3",
        ].sort(),
      );
    expect(posted).toEqual([]);
    const frame = page.locator("iframe").first().contentFrame();
    said.length = 0;
    await frame.getByRole("button", { name: "Save" }).click();
    await expect
      .poll(() => [...said].sort())
      .toEqual([
        "mb save: done",
        // A plain error in the host, which the SDK does not pass into the frame.
        "mb undeclared: The call failed.",
      ]);
    expect(posted).toEqual(["/api/v1/actions/add_note"]);
    said.length = 0;
    await frame.getByRole("button", { name: "Open other" }).click();
    await expect
      .poll(() => said)
      .toEqual(["mb other: This page is not declared on the block"]);
    said.length = 0;
    await frame.getByRole("button", { name: "Open", exact: true }).click();
    await expect
      .poll(() => said)
      .toEqual(["mb opened: stores/A", "mb open: done"]);
  } finally {
    await browser?.close();
    await vite.close();
  }
}, 60_000);

// The click that brought the reader to the page is still live as the drawing
// loads: a script that opens a page then must stay where it is (#907).
it("opens no page with the click that mounted the drawing", async () => {
  const vite = await startTestVite({
    name: "custom-block-arrival",
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        if (request.url === "/custom-block-arrival") {
          response.setHeader("content-type", "text/html");
          const script = `
            mb.open("A").then(
              () => console.log("mb load open: done"),
              (error) => console.log("mb load open: " + error.message),
            );`;
          const html = `<!doctype html><body><button id="arrive">Arrive</button><script type="module">
        import {mountReport} from "/src/reports/host.ts";
        import {blockDefinition} from "/src/pages/blocks/custom/index.tsx";
        import {blockPlugin} from "/src/pages/blocks/custom/bridge.ts";
        const brand = ${JSON.stringify(DEFAULT_NUMBER_BRAND)};
        document.getElementById("arrive").onclick = () => {
          const box = document.body.appendChild(document.createElement("div"));
          mountReport(box, blockDefinition(${JSON.stringify(script)}), {}, "light", "Drawing", false, brand, {plugins:[blockPlugin({filters:{}, parameter:null, width:"full", inputs:{link:"stores/[store]"}}, [], [], [], async (page) => { console.log("mb opened: " + page); })]});
        };
      </script>`;
          void server
            .transformIndexHtml("/custom-block-arrival", html)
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
      if (message.text().startsWith("mb ")) said.push(message.text());
    });
    await page.goto(`${vite.origin}/custom-block-arrival`);
    await page.getByRole("button", { name: "Arrive" }).click();
    await expect
      .poll(() => said)
      .toEqual([
        "mb load open: Opening a page requires transient user activation on the page",
      ]);
  } finally {
    await browser?.close();
    await vite.close();
  }
}, 60_000);

// One drawing's script asks to open a page all the time; the reader presses
// only in the other. A press opens one page, from a key as from the mouse, and
// only in the drawing it was in (#907).
const TICKER = `
  setInterval(() => {
    mb.open("A").then(
      () => console.log("mb tick: done"),
      (error) => console.log("mb tick: " + error.message),
    );
  }, 200);`;
const PRESSED = `
  const call = async (name, run) => {
    let answer = "done";
    try { await run(); } catch (error) { answer = error.message; }
    console.log("mb " + name + ": " + answer);
  };
  const once = document.createElement("button");
  once.textContent = "Once";
  once.onclick = async () => {
    await call("first", () => mb.open("A"));
    await call("second", () => mb.open("A"));
  };
  const key = document.createElement("button");
  key.textContent = "Key";
  key.onclick = () => { void call("key", () => mb.open("A")); };
  document.body.append(once, key);`;

it("opens one page per press, from a key too, and never from a press in another drawing", async () => {
  const vite = await startTestVite({
    name: "custom-block-presses",
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        if (request.url === "/custom-block-presses") {
          response.setHeader("content-type", "text/html");
          const html = `<!doctype html><body><script type="module">
        import {mountReport} from "/src/reports/host.ts";
        import {blockDefinition} from "/src/pages/blocks/custom/index.tsx";
        import {blockPlugin} from "/src/pages/blocks/custom/bridge.ts";
        const brand = ${JSON.stringify(DEFAULT_NUMBER_BRAND)};
        for (const [script, name] of [[${JSON.stringify(TICKER)}, "ticker"], [${JSON.stringify(PRESSED)}, "pressed"]]) {
          const box = document.body.appendChild(document.createElement("div"));
          mountReport(box, blockDefinition(script), {}, "light", name, false, brand, {plugins:[blockPlugin({filters:{}, parameter:null, width:"full", inputs:{link:"stores/[store]"}}, [], [], [], async (page) => { console.log("mb opened by " + name + ": " + page); })]});
        }
      </script>`;
          void server
            .transformIndexHtml("/custom-block-presses", html)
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
      if (message.text().startsWith("mb ")) said.push(message.text());
    });
    await page.goto(`${vite.origin}/custom-block-presses`);
    const refused =
      "mb tick: Opening a page requires transient user activation on the page";
    await expect.poll(() => said).toContain(refused);
    const pressed = page.locator("iframe").nth(1).contentFrame();
    said.length = 0;
    await pressed.getByRole("button", { name: "Once" }).click();
    await expect
      .poll(() => said.filter((line) => !line.startsWith("mb tick")))
      .toEqual([
        "mb opened by pressed: stores/A",
        "mb first: done",
        "mb second: One press opens one thing",
      ]);
    // The other drawing kept asking while the press was live, and was refused.
    await expect.poll(() => said).toContain(refused);
    said.length = 0;
    await pressed.getByRole("button", { name: "Key" }).focus();
    await page.keyboard.press("Enter");
    await expect
      .poll(() => said.filter((line) => !line.startsWith("mb tick")))
      .toEqual(["mb opened by pressed: stores/A", "mb key: done"]);
    await expect.poll(() => said).toContain(refused);
    expect(said.filter((line) => line.startsWith("mb tick"))).toEqual(
      said.filter((line) => line === refused),
    );
  } finally {
    await browser?.close();
    await vite.close();
  }
}, 60_000);
