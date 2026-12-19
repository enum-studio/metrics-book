import { chromium, type Browser } from "@playwright/test";
import { DEFAULT_NUMBER_BRAND } from "@metrics-book/charts";
import { expect, it } from "vitest";
import { recordsFor } from "../pages/blocks/custom/index";
import { startTestVite } from "../test-vite-server";

// An HTML app's script and a custom block's. Each answer goes to the console.
const script = (who: string) => `
  const say = (line) => console.log("${who} " + line);
  const seen = (one) => one.fields.note + "/" + one.author_name;
  const read = async (name, type, keys) => {
    try {
      const answer = await mb.records(type, keys);
      say(name + ": " + answer.records.map(seen).join());
    } catch (error) { say(name + ": " + error.message); }
  };
  const list = async (name, type, filter) => {
    try {
      const answer = await mb.recordList(type, filter);
      say(name + ": " + answer.records.map(seen).join() + " next=" + answer.next_cursor);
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
    await list("list declared", "product_note", {where: {status: "open"}, pageSize: 5});
    await list("list undeclared", "budget", {});
    await list("list path", "../me", {});
    await list("list unknown filter", "product_note", {sql: "x"});
    await list("list page size", "product_note", {pageSize: 201});
    await list("list many where", "product_note", {where: {a: "x", b: "x", c: "x", d: "x", e: "x"}});
    await list("list bad where", "product_note", {where: {status: {a: 1}}});
    await list("list bad field", "product_note", {where: {"Status;x": "open"}});
    await list("list refused", "product_note", {key: "DENY"});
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
              JSON.stringify({
                records: [
                  // A sign-in with no name of its own: the page may show the
                  // address, a script is never handed it.
                  {
                    fields: { note: "Seen" },
                    author_name: "sam@example.com",
                  },
                  { fields: { note: "Too" }, author_name: "Sam Reyes" },
                ],
                next_cursor: null,
              }),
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
      "declared: Seen/null,Too/Sam Reyes",
      "one key: Seen/null,Too/Sam Reyes",
      `undeclared: ${undeclared}`,
      `path: ${undeclared}`,
      `no keys: ${bounds}`,
      `too many: ${bounds}`,
      `not a key: ${bounds}`,
      "refused: No such record type.",
      "list declared: Seen/null,Too/Sam Reyes next=null",
      `list undeclared: ${undeclared}`,
      `list path: ${undeclared}`,
      "list unknown filter: List records with where, metric, from, to, key, pageSize and cursor",
      "list page size: List 1 to 200 records a page",
      "list many where: Filter by up to 4 choice fields",
      "list bad where: Filter a choice field by one declared option",
      "list bad field: Filter a choice field by one declared option",
      "list refused: No such record type.",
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
        "list declared",
        "list undeclared",
        "list path",
        "list unknown filter",
        "list page size",
        "list many where",
        "list bad where",
        "list bad field",
        "list refused",
      ].map((name) => `${name}: ${none}`),
      "end",
    ]);
    // Only the declared type's own route, from the app and from the block.
    const route = (keys: string[]) =>
      `GET /api/v1/records/product_note?keys_json=${encodeURIComponent(JSON.stringify(keys))}`;
    const found = (query: string) =>
      `GET /api/v1/records/product_note/find?${query}`;
    expect(asked.sort()).toEqual(
      [
        ...[["P-1", "7"], ["P-2"], ["DENY"]].map(route),
        found("where.status=open&page_size=5"),
        found("key=DENY"),
      ]
        .flatMap((url) => [url, url])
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
