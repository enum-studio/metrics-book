import { chromium, type Browser } from "@playwright/test";
import { createServer } from "node:http";
import { expect, it } from "vitest";
import { startTestVite } from "../../../test-vite-server";

/*
 * The call to an app in a real browser, between real origins: our page on
 * 127.0.0.1, the app and a second site on localhost. A redirect from the app
 * delivers neither the token nor a key to that site.
 */

const page = (app: string) => `<!doctype html><title>Page</title><body>
<script type="module">
  import {askPart} from "/src/pages/blocks/table/live-ask.ts";
  for (const path of ["/on_order", "/moved"]) {
    const asked = askPart({url: ${JSON.stringify(app)} + path, origin: ${JSON.stringify(app)},
      token: "part-token", contract: "trial-1", keys: ["A-1"], signal: new AbortController().signal});
    console.log("live " + path + " " + await asked.then(JSON.stringify, () => "refused"));
  }
</script></body>`;

it("reads the app's answer and follows none of its redirects", async () => {
  const reached: string[] = [];
  const cors = {
    "access-control-allow-headers": "authorization, content-type",
    "access-control-allow-methods": "POST",
  };
  const elsewhere = createServer((request, response) => {
    reached.push(request.method ?? "");
    response.writeHead(204, { "access-control-allow-origin": "*", ...cors });
    response.end();
  });
  const app = createServer((request, response) => {
    const headers = {
      "access-control-allow-origin": request.headers.origin ?? "",
      ...cors,
    };
    if (request.method === "OPTIONS") response.writeHead(204, headers).end();
    else if (request.url === "/moved")
      response
        .writeHead(307, {
          ...headers,
          location: `http://localhost:${portOf(elsewhere)}/taken`,
        })
        .end();
    else
      response
        .writeHead(200, { ...headers, "content-type": "application/json" })
        .end(JSON.stringify({ rows: {} }));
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
  const vite = await startTestVite({
    name: "live-ask-test",
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        if (request.url !== "/live-ask-test") {
          next();
          return;
        }
        void server
          .transformIndexHtml(
            "/live-ask-test",
            page(`http://localhost:${portOf(app)}`),
          )
          .then((html) => {
            response.setHeader("content-type", "text/html");
            response.end(html);
          }, next);
      });
    },
  });
  let browser: Browser | undefined;
  try {
    browser = await chromium.launch();
    const opened = await browser.newPage();
    const said: string[] = [];
    opened.on("console", (message) => {
      if (message.text().startsWith("live ")) said.push(message.text());
    });
    await opened.goto(`${vite.origin}/live-ask-test`);
    await expect
      .poll(() => said, { timeout: 30_000 })
      .toEqual(['live /on_order {"rows":{}}', "live /moved refused"]);
    expect(reached).toEqual([]);
  } finally {
    await browser?.close();
    await vite.close();
    for (const server of [app, elsewhere]) {
      server.closeAllConnections();
      server.close();
    }
  }
}, 90_000);
