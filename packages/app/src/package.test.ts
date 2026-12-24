import { execFileSync, spawn } from "node:child_process";
import { generateKeyPairSync, sign } from "node:crypto";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createContext, runInContext } from "node:vm";
import { afterAll, beforeAll, expect, it, onTestFinished, vi } from "vitest";

// The tarball npm would publish, used from a folder outside the workspace: what
// an app in another repository installs.
const PACKAGE = fileURLToPath(new URL("..", import.meta.url));
let outside: string;
let installed: string;
let files: string[];

beforeAll(() => {
  outside = mkdtempSync(join(tmpdir(), "mb-app-"));
  const stdout = execFileSync(
    "pnpm",
    ["pack", "--json", "--pack-destination", outside],
    { cwd: PACKAGE, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  );
  // The prepack build may print before the JSON document.
  const packed = JSON.parse(stdout.slice(stdout.indexOf("{"))) as {
    filename: string;
    files: { path: string }[];
  };
  files = packed.files.map(({ path }) => path).sort();
  installed = join(outside, "node_modules/@metrics-book/app");
  mkdirSync(installed, { recursive: true });
  execFileSync("tar", [
    "-xzf",
    join(outside, packed.filename.split("/").at(-1) ?? ""),
    "-C",
    installed,
    "--strip-components",
    "1",
  ]);
  cpSync(
    realpathSync(join(PACKAGE, "node_modules/jose")),
    join(outside, "node_modules/jose"),
    { recursive: true, dereference: true },
  );
  writeFileSync(join(outside, "package.json"), '{"type": "module"}\n');
}, 120_000);
afterAll(() => {
  rmSync(outside, { recursive: true, force: true });
});

it("packs the two entries, their types and the vectors, and nothing else", () => {
  expect(files).toEqual([
    "LICENSE",
    "README.md",
    "dist/browser.d.ts",
    "dist/browser.js",
    "dist/server.d.ts",
    "dist/server.js",
    "package.json",
    "vectors.json",
  ]);
});

it("gives the page's entry no dependency, so any bundler or none can serve it", () => {
  expect(readFileSync(join(installed, "dist/browser.js"), "utf8")).not.toMatch(
    /^\s*import\b/mu,
  );
});

it("runs and types for an app outside this repository", () => {
  writeFileSync(
    join(outside, "app.ts"),
    [
      'import { connect, type MetricsBook } from "@metrics-book/app/browser";',
      'import { metricsBook, need, type Person, Refused } from "@metrics-book/app/server";',
      'import vectors from "@metrics-book/app/vectors.json" with { type: "json" };',
      "const { person } = metricsBook({ stack: vectors.stack, origin: vectors.origin });",
      "export const open = (): MetricsBook => connect({ stack: vectors.stack });",
      "export async function ask(request: Request): Promise<Person> {",
      '  const who = await person(request); need(who, "see_orders"); return who;',
      "}",
      "const error: unknown = await ask(new Request(vectors.origin)).catch((cause: unknown) => cause);",
      "console.log(error instanceof Refused && error.status);",
    ].join("\n"),
  );
  execFileSync(
    join(PACKAGE, "node_modules/.bin/tsc"),
    [
      ...["--noEmit", "--strict", "--target", "es2024", "--module", "nodenext"],
      ...["--lib", "es2024,dom,dom.iterable", "app.ts"],
    ],
    { cwd: outside, stdio: "inherit" },
  );
  expect(
    execFileSync(process.execPath, ["app.ts"], {
      cwd: outside,
      encoding: "utf8",
    }).trim(),
  ).toBe("401");
});

// The guide's app whose server draws its pages, as a reader copies it: its two files
// run beside the installed package, and its script runs in tabs that share the cookies
// of one browser. Only the two addresses are changed, to this machine's.
const GUIDE = new URL(
  "../../../apps/docs/src/content/docs/guides/apps-with-a-backend.md",
  import.meta.url,
);
const NAME = "__Host-mb_app";

/** An address of this machine that nothing listens at. */
async function freeAddress() {
  const server = createServer().listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return { port, address: `http://127.0.0.1:${String(port)}` };
}

it("runs the guide's app: a first page, a second, a form, two tabs with another person, and no cookies", async () => {
  const pair = generateKeyPairSync("ed25519");
  const key = { ...pair.publicKey.export({ format: "jwk" }), kid: "guide" };
  const stackServer = createServer((_, response) => {
    response.setHeader("Content-Type", "application/json");
    response.end(JSON.stringify({ keys: [{ ...key, alg: "EdDSA" }] }));
  }).listen(0, "127.0.0.1");
  await new Promise((resolve) => stackServer.once("listening", resolve));
  const stack = `http://127.0.0.1:${String((stackServer.address() as AddressInfo).port)}`;
  const { port, address: origin } = await freeAddress();

  const guide = readFileSync(GUIDE, "utf8");
  for (const [language, name] of [
    ["ts", "server.ts"],
    ["js", "page.js"],
  ] as const) {
    const start = guide.indexOf(`\`\`\`${language}\n// ${name}`);
    expect(start).toBeGreaterThan(-1);
    const from = guide.indexOf("\n", start) + 1;
    writeFileSync(
      join(outside, name),
      guide
        .slice(from, guide.indexOf("\n```", from) + 1)
        .replaceAll("https://metrics.example.com", stack)
        .replaceAll("https://purchasing.example.com", origin),
    );
  }
  const app = spawn(process.execPath, ["server.ts"], {
    cwd: outside,
    env: { ...process.env, PORT: String(port) },
    stdio: ["ignore", "inherit", "inherit"],
  });
  onTestFinished(() => {
    app.kill();
    stackServer.close();
    stackServer.closeAllConnections();
  });
  await vi.waitFor(() => fetch(origin), { timeout: 20_000, interval: 50 });

  const shell = { person: "person-1", permissions: ["see_orders"] };
  const token = () => {
    const iat = Math.floor(Date.now() / 1000);
    const text = [
      { alg: "EdDSA", typ: "mb-app+jwt", kid: "guide" },
      {
        ...{ iss: stack, aud: origin, use: "app", contract: "trial-1" },
        ...{ sub: shell.person, email: "a@example.com", name: "Example" },
        ...{ permissions: shell.permissions, attributes: {} },
        ...{ visit: "visit-1", jti: "token-1", iat, exp: iat + 60 },
      },
    ]
      .map((each) => Buffer.from(JSON.stringify(each)).toString("base64url"))
      .join(".");
    return `${text}.${sign(null, Buffer.from(text), pair.privateKey).toString("base64url")}`;
  };

  let jar = "";
  let keeps = true;
  const browse = async (input: string | URL, init: RequestInit = {}) => {
    const url = new URL(input, origin);
    const method = (init.method ?? "GET").toUpperCase();
    const headers = new Headers(init.headers);
    if (jar !== "") headers.set("Cookie", `${NAME}=${jar}`);
    if (method !== "GET") headers.set("Origin", origin);
    const { signal = null } = init;
    const response = await fetch(url, { method, headers, signal });
    const set = response.headers.get("set-cookie");
    if (set !== null && keeps)
      jar = /^__Host-mb_app=([^;]*);/u.exec(set)?.[1] ?? "";
    return response;
  };
  const contentOf = (html: string) =>
    /<body[^>]*>([^]*)<\/body>/u.exec(html)?.[1] ?? "";

  /** One tab: what it has shown, each with whom the server drew it for. */
  function openTab() {
    const stored = new Map<string, string>();
    const tab = {
      loads: 0,
      shown: [] as string[],
      paths: [] as unknown[],
      notices: [] as unknown[],
      submit: (_path: string): unknown => undefined,
      say: (_event: string, _value: unknown): void => undefined,
      go,
    };
    async function go(path: string) {
      const load = (tab.loads += 1);
      const page = await browse(path);
      expect(page.status).toBe(200);
      expect(page.headers.get("content-security-policy")).toBe(
        `frame-ancestors ${stack}`,
      );
      const html = await page.text();
      const drawnFor = /<body hidden data-person="([^"]*)">/u.exec(html)?.[1];
      let nodes: unknown[] = [contentOf(html)];
      const body = {
        dataset: { person: drawnFor },
        replaceChildren: (...given: unknown[]) => {
          nodes = given;
        },
        set hidden(_: boolean) {
          if (load === tab.loads)
            tab.shown.push(`${String(drawnFor)}|${nodes.join("")}`);
        },
      };
      const document = Object.assign(new EventTarget(), {
        ...{ readyState: "interactive", visibilityState: "visible" },
        ...{ body, hasFocus: () => true, createElement: () => ({}) },
      });
      const { port1, port2 } = new MessageChannel();
      onTestFinished(() => {
        port1.close();
      });
      port1.onmessage = ({
        data: { id, call, args },
      }: MessageEvent<{ id: number; call: string; args: unknown }>) => {
        if (call === "path") tab.paths.push(args);
        if (call === "notice") tab.notices.push(args);
        const value = call === "token" ? { token: token() } : [];
        port1.postMessage({ id, ok: true, value });
      };
      const window: EventTarget & { parent?: unknown } = new EventTarget();
      const parent = {
        postMessage: () => {
          const data = { type: "mb.port", contract: "trial-1" };
          queueMicrotask(() =>
            window.dispatchEvent(
              Object.assign(new Event("message"), {
                ...{ source: parent, origin: stack, ports: [port2], data },
              }),
            ),
          );
        },
      };
      window.parent = parent;
      tab.say = (event, value) => {
        port1.postMessage({ event, value });
      };
      tab.submit = (action) =>
        document.dispatchEvent(
          Object.defineProperty(new Event("submit"), "target", {
            value: { action: `${origin}${action}`, method: "post" },
          }),
        );
      const { href, pathname, search } = new URL(path, origin);
      const context = createContext({
        ...{ window, document, console, URL, Headers, AbortController },
        ...{ AbortSignal, TextDecoder, atob, setTimeout, clearTimeout },
        FormData: class {},
        DOMParser: class {
          parseFromString = (text: string) => ({
            body: { childNodes: [contentOf(text)] },
          });
        },
        location: {
          ...{ href, origin, pathname, search },
          reload: () => void go(path),
          replace: (next: string) => void go(next),
        },
        // A page that was left does nothing more.
        fetch: (input: string | URL, init?: RequestInit) =>
          load === tab.loads
            ? browse(input, init)
            : new Promise(() => undefined),
        sessionStorage: {
          getItem: (name: string) => stored.get(name) ?? null,
          setItem: (name: string, value: string) => stored.set(name, value),
          removeItem: (name: string) => stored.delete(name),
        },
      });
      // No module of this realm can have globals of its own, so the two are one script.
      const script = await (await fetch(`${origin}/page.js`)).text();
      const imported = /^import .* from "(.*)";$/mu.exec(script)?.[1] ?? "";
      const sdk = await (await fetch(`${origin}${imported}`)).text();
      runInContext(
        `(async () => {${sdk.replace(/^export /gmu, "")}
${script.replace(/^import .*$/mu, "")}})()`,
        context,
      );
    }
    return tab;
  }
  const shows = (tab: { shown: string[] }, times: number, text: string) =>
    vi.waitFor(
      () => {
        expect(tab.shown).toHaveLength(times);
        expect(tab.shown.at(-1)).toContain(text);
      },
      { timeout: 10_000, interval: 20 },
    );

  // The first page is drawn for nobody, so nothing of it is shown.
  const tab = openTab();
  await tab.go("/orders");
  await shows(
    tab,
    1,
    'person-1|\n<h1>Orders</h1><p><a href="/orders/PO-1042">',
  );
  expect(tab.loads).toBe(2);
  await tab.go("/orders/PO-1042");
  await shows(tab, 2, "person-1|\n<h1>PO-1042</h1><p>open</p>");
  expect(tab.loads).toBe(3);
  await vi.waitFor(() => {
    expect(tab.paths.at(-1)).toBe("/orders/PO-1042");
  });

  tab.submit("/orders/PO-1042");
  await vi.waitFor(() => {
    expect(tab.notices).toEqual([expect.stringContaining("edit_orders")]);
  });
  shell.permissions = ["see_orders", "edit_orders"];
  tab.submit("/orders/PO-1042");
  await shows(tab, 3, "<p>received</p>");
  tab.say("path", "/orders");
  await shows(tab, 4, "PO-1042</a>: received");

  // Someone else signs in while the last person's cookie lives, and has two tabs.
  shell.person = "person-2";
  const two = [openTab(), openTab()];
  await Promise.all(two.map((each) => each.go("/orders")));
  for (const each of two) await shows(each, 1, "person-2|\n<h1>Orders</h1>");

  // A person who holds nothing is told so, and the page does not go round.
  shell.permissions = [];
  jar = "";
  const lacks = openTab();
  await lacks.go("/orders");
  await shows(lacks, 1, "Ask an administrator for: see_orders.</p>");
  expect(lacks.loads).toBe(2);

  // This browser keeps no cookie: the page comes with a token.
  shell.permissions = ["see_orders"];
  keeps = false;
  jar = "";
  const without = openTab();
  await without.go("/orders/PO-1043");
  await shows(without, 1, "|\n<h1>PO-1043</h1><p>open</p>");
  expect(without.loads).toBe(1);
}, 60_000);
