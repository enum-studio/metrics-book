import { chromium, type Browser } from "@playwright/test";
import { createServer } from "node:http";
import { once } from "node:events";
import { DEFAULT_NUMBER_BRAND } from "@metrics-book/charts";
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { startTestVite } from "../../../test-vite-server";
import { loadDespiteNetworkChanges } from "../../../test-network";
import { mountReport } from "../../../reports/host";
import { blockDefinition } from ".";
import { blockPlugin } from "./bridge";
import { pageFilters } from "../../filters";

it("keeps the report sandbox, opaque origin and credential-free provision with the page policy unchanged", async () => {
  document.cookie = "session=host_only";
  const mount = mountReport(
    document.body,
    blockDefinition(
      "document.body.textContent = 'Custom'; document.body.dataset.width = Anfra.block.width; document.body.dataset.probe = 'passed';",
    ),
    {},
    "light",
    "Custom",
    false,
    DEFAULT_NUMBER_BRAND,
    {
      plugins: [
        blockPlugin(
          {
            filters: pageFilters(
              [],
              {},
              { today: "2026-11-24", weekStarts: "monday" },
            ),
            parameter: null,
            width: "half",
          },
          [],
          [],
        ),
      ],
    },
  );
  try {
    expect(mount.frame.getAttribute("sandbox")).toBe("allow-scripts");
    const literal = /"default-src 'none';[^"\n]+"/.exec(
      readFileSync("../api/src/spa/report-frame.ts", "utf8"),
    )?.[0];
    if (literal === undefined) throw new Error("Report frame policy missing");
    const policy: unknown = JSON.parse(literal);
    if (typeof policy !== "string")
      throw new Error("Report frame policy malformed");
    let outsideRequests = 0;
    const server = createServer((request, response) => {
      if (request.url === "/outside") {
        outsideRequests += 1;
        response.setHeader("access-control-allow-origin", "*");
      }
      response.setHeader("content-type", "text/html");
      if (request.url === "/report-frame")
        response.setHeader("content-security-policy", policy);
      response.end("<!doctype html><title>Report</title><body></body>");
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (address === null || typeof address === "string")
      throw new Error("No test listener");
    let browser: Browser | undefined;
    try {
      browser = await chromium.launch();
      const page = await browser.newPage();
      await page.context().addCookies([
        {
          name: "session",
          value: "host_only",
          url: `http://127.0.0.1:${String(address.port)}`,
        },
      ]);
      await page.goto(`http://127.0.0.1:${String(address.port)}/report-frame`);
      const attached = page.waitForEvent("frameattached");
      await page.evaluate((source) => {
        const frame = document.createElement("iframe");
        frame.name = "drawing";
        frame.setAttribute("sandbox", "allow-scripts");
        frame.srcdoc = source;
        document.body.append(frame);
      }, mount.frame.srcdoc);
      const drawing = await attached;
      await drawing.waitForFunction(
        () => document.body.dataset.probe === "passed",
      );
      expect(await drawing.evaluate(() => document.body.dataset.width)).toBe(
        "half",
      );
      expect(
        await drawing.evaluate(
          async (url) => {
            try {
              await fetch(url);
              return "sent";
            } catch (error) {
              if (!(error instanceof TypeError)) throw error;
              return "refused";
            }
          },
          `http://127.0.0.1:${String(address.port)}/outside`,
        ),
      ).toBe("refused");
      expect(outsideRequests).toBe(0);
      expect(
        await drawing.evaluate(() => {
          let cookieReadable = false;
          try {
            cookieReadable = document.cookie.includes("host_only");
          } catch (error) {
            if (
              !(error instanceof DOMException) ||
              error.name !== "SecurityError"
            )
              throw error;
          }
          return { origin: window.origin, cookieReadable };
        }),
      ).toEqual({ origin: "null", cookieReadable: false });
    } finally {
      await browser?.close();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => {
          if (error) reject(error);
          else resolve();
        }),
      );
    }
    expect(mount.frame.srcdoc).not.toContain("host_only");
    expect(mount.frame.srcdoc).not.toContain('"canViewGeneratedSql":true');
    expect(mount.frame.srcdoc).not.toMatch(/"(?:cookie|token|credential)":/);
    const host = readFileSync("src/reports/host.ts", "utf8");
    expect(host).not.toMatch(/allowOrigins|allow-same-origin/);
    const component = readFileSync("src/pages/blocks/custom/index.tsx", "utf8");
    expect(component).toContain("src={framePath}");
    expect(component).not.toContain("srcDoc=");
  } finally {
    mount.unmount();
    document.cookie = "session=;max-age=0";
  }
}, 30_000);

it("requires a real click before the frame may run a declared action", async () => {
  const posted: string[] = [];
  const vite = await startTestVite({
    name: "activation-test",
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        if (request.url === "/api/v1/actions/add_note") {
          posted.push(request.method ?? "");
          response.setHeader("content-type", "application/json");
          response.end(JSON.stringify({ record_id: "note" }));
        } else if (request.url === "/activation-test") {
          response.setHeader("content-type", "text/html");
          const html = `<!doctype html><body><script type="module">
        const brand = ${JSON.stringify(DEFAULT_NUMBER_BRAND)};
        import {mountReport} from "/src/reports/host.ts";
        import {blockDefinition} from "/src/pages/blocks/custom/index.tsx";
        import {blockPlugin} from "/src/pages/blocks/custom/bridge.ts";
        const script = 'const button = document.createElement("button"); button.textContent = "Add note"; document.body.append(button); const run = async () => {try {await Anfra.block.action("add_note", {entity_key:"P-1", fields:{}}); document.body.dataset.result="posted";} catch(error) {document.body.dataset.result=error.message;} console.log("block result: " + document.body.dataset.result);}; button.onclick=async () => {const first = run(); try {await Anfra.block.action("add_note", {entity_key:"P-1", fields:{}}); document.body.dataset.second="posted";} catch(error) {document.body.dataset.second=error.message;} await first; try {await Anfra.block.action("add_note", {entity_key:"P-1", fields:{}}); document.body.dataset.third="posted";} catch(error) {document.body.dataset.third=error.message;}}; run();';
        mountReport(document.body, blockDefinition(script), {}, "light", "Actions", false, brand, {plugins:[blockPlugin({filters:{}, parameter:null, width:"full"}, [], ["add_note"])]});
      </script>`;
          void server
            .transformIndexHtml("/activation-test", html)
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
    // Every action request Chromium sends, on every attempt, counts, so an
    // action that ran on a load a network change then aborted is not lost.
    const context = await launched.newContext();
    const issued: string[] = [];
    context.on("request", (request) => {
      if (request.url().endsWith("/api/v1/actions/add_note"))
        issued.push(request.method());
    });
    const { page } = await loadDespiteNetworkChanges(
      () => context.newPage(),
      async (opened) => {
        // The block reports its first call on the console, so nothing runs in
        // the page before it: Playwright's own calls carry a user gesture.
        const result = opened.waitForEvent("console", {
          predicate: (message) => message.text().startsWith("block result: "),
        });
        await opened.goto(`${vite.origin}/activation-test`);
        return (await result).text();
      },
    );
    const frame = page.frameLocator("iframe");
    expect(await frame.locator("body").getAttribute("data-result")).toContain(
      "user activation",
    );
    expect(issued).toEqual([]);
    expect(posted).toEqual([]);
    await frame.getByRole("button", { name: "Add note" }).click();
    await frame.locator('body[data-result="posted"]').waitFor();
    await frame.locator("body[data-third]").waitFor();
    expect(await frame.locator("body").getAttribute("data-second")).toContain(
      "user activation",
    );
    expect(await frame.locator("body").getAttribute("data-third")).toContain(
      "user activation",
    );
    expect(issued).toEqual(["POST"]);
    expect(posted).toEqual(["POST"]);
  } finally {
    await browser?.close();
    await vite.close();
  }
}, 30_000);
