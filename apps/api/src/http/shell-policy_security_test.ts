import { type Browser, chromium } from "@playwright/test";
import { once } from "node:events";
import { createServer, type Server } from "node:http";
import { expect, it } from "vitest";
import { shellPolicy } from "./security-headers.js";

/*
 * The policy of a person's page in a real browser (D17): its script reaches the
 * origins of the apps they may open, and no other, whatever that other one
 * allows.
 */

const PROBE = (origins: string[]) => `
  for (const origin of ${JSON.stringify(origins)}) {
    const said = await fetch(origin + "/x", {method: "POST", body: "{}"})
      .then(() => "reached", () => "blocked");
    console.log("probe " + origin + " " + said);
  }`;

it("lets the page ask the declared origins and no other", async () => {
  const heard: string[] = [];
  const open = async (server: Server) => {
    server.listen(0, "localhost");
    await once(server, "listening");
    const address = server.address();
    if (address === null || typeof address === "string")
      throw new Error("No port");
    return `http://localhost:${String(address.port)}`;
  };
  const answering = (name: string) =>
    createServer((_request, response) => {
      heard.push(name);
      response.writeHead(200, { "access-control-allow-origin": "*" }).end();
    });
  const declared = answering("declared");
  const undeclared = answering("undeclared");
  const apps = [await open(declared), await open(undeclared)];
  const [allowed = "", other = ""] = apps;
  const ours = createServer((request, response) => {
    if (request.url === "/probe.js")
      response
        .writeHead(200, { "content-type": "text/javascript" })
        .end(PROBE(apps));
    else
      response
        .writeHead(200, {
          "content-type": "text/html",
          "content-security-policy": shellPolicy([allowed]),
        })
        .end('<!doctype html><script type="module" src="/probe.js"></script>');
  });
  const origin = await open(ours);
  let browser: Browser | undefined;
  try {
    browser = await chromium.launch();
    const page = await browser.newPage();
    const said: string[] = [];
    page.on("console", (message) => {
      if (message.text().startsWith("probe ")) said.push(message.text());
    });
    await page.goto(origin);
    await expect
      .poll(() => said, { timeout: 30_000 })
      .toEqual([`probe ${allowed} reached`, `probe ${other} blocked`]);
    expect(heard).toEqual(["declared"]);
  } finally {
    await browser?.close();
    for (const server of [ours, declared, undeclared]) {
      server.closeAllConnections();
      server.close();
    }
  }
}, 90_000);
