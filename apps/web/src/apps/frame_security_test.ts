import { chromium, type Browser } from "@playwright/test";
import { createServer } from "node:http";
import { expect, it } from "vitest";
import { startTestVite } from "../test-vite-server";

/*
 * The frame and the bridge between two real origins: our page on 127.0.0.1 and
 * the app on localhost, whose hosts differ. A window, an origin and a port that
 * is handed over are the browser's own here.
 */

/** The app's page: it says hello, asks for a token and moves on when told to. */
const APP = `<!doctype html><title>App</title><body><script>
  const say = (line) => console.log("app " + line);
  try { say("shell: " + parent.document.title); } catch { say("shell: closed"); }
  try { say("cookie: " + document.cookie); } catch { say("cookie: closed"); }
  addEventListener("message", ({data, origin, ports}) => {
    if (data?.type !== "mb.port") return;
    say("port from " + origin + " at " + data.path + " ports " + ports.length);
    const port = ports[0];
    window.port = port;
    port.onmessage = ({data}) => say("answer " + JSON.stringify(data));
    port.postMessage({id: 1, call: "can", args: "see_orders"});
    port.postMessage({id: 2, call: "token"});
    port.postMessage({id: 3, call: "open", args: {key: "A-1", page: "products/[product]"}});
  });
  parent.postMessage({type: "mb.hello", contract: "trial-1"}, "*");
</script><a id="top" href="/moved" target="_top">Take over</a> <a id="away" href="AWAY">Away</a></body>`;
/** Another site in the same frame, saying the same words. */
const ELSEWHERE = `<!doctype html><title>Elsewhere</title><body><script>
  addEventListener("message", ({data}) => {
    if (data?.type === "mb.port") console.log("app elsewhere got a port");
  });
  parent.postMessage({type: "mb.hello", contract: "trial-1"}, "*");
  console.log("app elsewhere said hello");
</script></body>`;

const page = (origin: string) => `<!doctype html><title>Shell</title>
<body><div id="root" style="position:relative;height:400px"></div><script type="module">
  import {createElement} from "react";
  import {createRoot} from "react-dom/client";
  import {AppFrame} from "/src/apps/frame.tsx";
  const app = {name: "purchasing", label: "Purchasing", origin: ${JSON.stringify(origin)}, version: "v1",
    screens: [], permissions: ["see_orders"], labels: {see_orders: "See orders"},
    actions: [], records: [], pages: ["products/[product]"], opens: {}};
  const tell = (what) => (value) => console.log("shell " + what + ": " + String(value));
  createRoot(document.getElementById("root")).render(createElement(AppFrame, {
    app, person: "p-1", address: "/orders", onRetry: tell("retry"), onTitle: () => {}, onPath: tell("path"),
    onUnsaved: () => {}, onNotice: tell("notice"), onOpen: tell("open"), onToken: () => {}, onPermissions: tell("permissions"),
    onFailure: tell("failure"), onStopped: tell("stopped")}));
</script></body>`;

it("gives a port to the app's own page alone, shows it nothing of ours, and gives none once the frame has moved", async () => {
  const elsewhere = createServer((_request, response) => {
    response.setHeader("content-type", "text/html");
    response.end(ELSEWHERE);
  });
  const app = createServer((_request, response) => {
    response.setHeader("content-type", "text/html");
    response.end(APP.replace("AWAY", `http://localhost:${portOf(elsewhere)}/`));
  });
  const portOf = (server: typeof app) => {
    const address = server.address();
    if (address === null || typeof address === "string")
      throw new Error("No port");
    return String(address.port);
  };
  const listen = (server: typeof app) =>
    new Promise<void>((resolve) => {
      server.listen(0, "localhost", resolve);
    });
  await listen(elsewhere);
  await listen(app);
  const origin = `http://localhost:${portOf(app)}`;
  const asked: unknown[] = [];
  const vite = await startTestVite({
    name: "app-frame-test",
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        if (request.url === "/api/v1/apps/purchasing/token") {
          let body = "";
          request.on("data", (chunk: Buffer) => (body += chunk.toString()));
          request.on("end", () => {
            asked.push(JSON.parse(body));
            response.setHeader("content-type", "application/json");
            response.end(
              JSON.stringify({
                token: "one-minute",
                expires_at: 1,
                permissions: ["see_orders"],
              }),
            );
          });
        } else if (request.url === "/app-frame-test") {
          void server
            .transformIndexHtml("/app-frame-test", page(origin))
            .then((html) => {
              response.setHeader("content-type", "text/html");
              response.end(html);
            }, next);
        } else next();
      });
    },
  });
  let browser: Browser | undefined;
  try {
    browser = await chromium.launch();
    const opened = await browser.newPage();
    const said: string[] = [];
    opened.on("console", (message) => {
      if (/^(?:app|shell) /u.test(message.text())) said.push(message.text());
    });
    await opened.goto(`${vite.origin}/app-frame-test`);
    const heard = (line: string) =>
      expect.poll(() => said, { timeout: 15_000 }).toContain(line);

    await heard(`app port from ${vite.origin} at /orders ports 1`);
    await heard('app answer {"id":1,"ok":true,"value":true}');
    await heard(
      'app answer {"id":2,"ok":true,"value":{"token":"one-minute","expires_at":1,"permissions":["see_orders"]}}',
    );
    expect(said).toContain("app shell: closed");
    // Opening a page takes the person's own press, and nobody pressed.
    await expect
      .poll(() => said.filter((line) => line.includes('"id":3')).join())
      .toContain("forbidden");
    expect(said.some((line) => line.startsWith("shell open"))).toBe(false);
    expect(asked).toEqual([
      { person: "p-1", origin, visit: expect.any(String) as string },
    ]);

    // Its link to take over the window does nothing.
    const inside = opened.frameLocator("iframe.app-frame");
    await inside.locator("#top").click();
    await opened.waitForTimeout(500);
    expect(opened.url()).toBe(`${vite.origin}/app-frame-test`);

    // The same window, another origin: it says hello and hears nothing.
    await inside.locator("#away").click();
    await heard("app elsewhere said hello");
    await opened.waitForTimeout(1_000);
    expect(said).not.toContain("app elsewhere got a port");
    expect(asked).toHaveLength(1);
  } finally {
    await browser?.close();
    await vite.close();
    for (const server of [app, elsewhere]) {
      server.closeAllConnections();
      server.close();
    }
  }
}, 90_000);
