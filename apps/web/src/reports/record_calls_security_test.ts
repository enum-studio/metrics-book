import { chromium, type Browser } from "@playwright/test";
import { DEFAULT_NUMBER_BRAND } from "@metrics-book/charts";
import { expect, it } from "vitest";
import { recordsFor } from "../pages/blocks/custom/index";
import { startTestVite } from "../test-vite-server";

// An HTML app's script and a custom block's. Each answer goes to the console.
const script = (who: string) => `
  const say = (line) => console.log("${who} " + line);
  const read = async (name, type, keys) => {
    try {
      const answer = await mb.records(type, keys);
      say(name + ": " + answer.records.map((one) => one.fields.note).join());
    } catch (error) { say(name + ": " + error.message); }
  };
  say("actions: " + mb.actions.join() + " frozen " + Object.isFrozen(mb.actions));
  void (async () => {
    await read("declared", "product_note", ["P-1", 7]);
    await read("one key", "product_note", "P-2");
    await read("undeclared", "budget", "P-1");
    await read("path", "../me", "P-1");
    await read("no keys", "product_note", []);
    await read("too many", "product_note", Array.from({length: 201}, (_, at) => "K" + at));
    await read("not a key", "product_note", [{a: 1}]);
    await read("refused", "product_note", "DENY");
    say("end");
  })();
`;
const APP = `<!doctype html><body><script>${script("app")}</script>`;
const PREVIEW = `<!doctype html><body><script>${script("preview")}</script>`;
const BLOCK = `${script("block")}
  say("block actions: " + Anfra.block.actions.join());
`;

const PAGE = `<!doctype html><body><div id="app"></div><div id="preview"></div><div id="block"></div><script type="module">
  import {mountReport} from "/src/reports/host.ts";
  import {appPlugin, noAppCalls} from "/src/reports/calls.ts";
  import {blockDefinition} from "/src/pages/blocks/custom/index.tsx";
  import {blockPlugin} from "/src/pages/blocks/custom/bridge.ts";
  const brand = ${JSON.stringify(DEFAULT_NUMBER_BRAND)};
  const show = (id, html, block, app) => mountReport(document.getElementById(id), html, {}, "light", id, false, brand, block, app);
  show("app", ${JSON.stringify(APP).replaceAll("<", "\\u003c")}, undefined, appPlugin({
    actions: ["add_note"], records: ["product_note"], open: async () => {}, confirm: async () => false}));
  show("preview", ${JSON.stringify(PREVIEW).replaceAll("<", "\\u003c")}, undefined, noAppCalls());
  show("block", blockDefinition(${JSON.stringify(BLOCK).replaceAll("<", "\\u003c")}), {plugins: [
    blockPlugin({filters: {}, parameter: null, width: "full"}, [], ["add_note", "flag"], [], undefined, undefined,
      {records: ["product_note"], offered: ["add_note"]}),
  ]});
</script>`;

it("reads only the record types a script declares, through the records route, and lists the actions its reader may run", async () => {
  const asked: string[] = [];
  const vite = await startTestVite({
    name: "record-calls-test",
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        const url = request.url ?? "";
        if (url.startsWith("/api/")) {
          asked.push(`${request.method ?? ""} ${url}`);
          response.setHeader("content-type", "application/json");
          if (url.includes("DENY")) {
            response.statusCode = 404;
            response.end(
              JSON.stringify({
                code: "record_type_not_found",
                message: "No such record type.",
              }),
            );
          } else
            response.end(
              JSON.stringify({ records: [{ fields: { note: "Seen" } }] }),
            );
        } else if (url === "/record-calls-test") {
          response.setHeader("content-type", "text/html");
          void server
            .transformIndexHtml("/record-calls-test", PAGE)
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
      if (/^(app|preview|block)\b/.test(message.text()))
        said.push(message.text());
    });
    await page.goto(`${vite.origin}/record-calls-test`);
    await expect
      .poll(() => said.filter((line) => line.endsWith(" end")).length, {
        timeout: 30_000,
      })
      .toBe(3);
    const heard = (who: string) =>
      said
        .filter((line) => line.startsWith(`${who} `))
        .map((line) => line.slice(who.length + 1));
    const bounds = "Read records with 1 to 200 entity keys";
    const reads = (undeclared: string) => [
      "declared: Seen",
      "one key: Seen",
      `undeclared: ${undeclared}`,
      `path: ${undeclared}`,
      `no keys: ${bounds}`,
      `too many: ${bounds}`,
      `not a key: ${bounds}`,
      "refused: No such record type.",
      "end",
    ];
    expect(heard("app")).toEqual([
      "actions: add_note frozen true",
      ...reads("This record type is not declared for this app"),
    ]);
    // The block's page declares two actions; its reader may run one.
    expect(heard("block").sort()).toEqual(
      [
        "actions: add_note frozen true",
        "block actions: add_note",
        ...reads("This record type is not declared on the block"),
      ].sort(),
    );
    const none = "This record type is not declared for this app";
    expect(heard("preview")).toEqual([
      "actions:  frozen true",
      ...[
        "declared",
        "one key",
        "undeclared",
        "path",
        "no keys",
        "too many",
        "not a key",
        "refused",
      ].map((name) => `${name}: ${none}`),
      "end",
    ]);
    // Only the declared type's own route, from the app and from the block.
    const route = (keys: string[]) =>
      `GET /api/v1/records/product_note?keys_json=${encodeURIComponent(JSON.stringify(keys))}`;
    expect(asked.sort()).toEqual(
      [["P-1", "7"], ["P-2"], ["DENY"]]
        .flatMap((keys) => [route(keys), route(keys)])
        .sort(),
    );
  } finally {
    await browser?.close();
    await vite.close();
  }
}, 90_000);

it("gives a block's record types to a person on their screen alone, never to a preview or an export", () => {
  const declared = ["product_note"];
  expect(recordsFor("person:reader", declared)).toBe(declared);
  for (const viewer of [
    "preview:service_account",
    "preview:person",
    "anonymous",
    null,
    undefined,
  ] as const)
    expect(recordsFor(viewer, declared)).toEqual([]);
});
