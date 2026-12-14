import { chromium, type Browser } from "@playwright/test";
import { DEFAULT_NUMBER_BRAND } from "@metrics-book/charts";
import { QueryClient } from "@tanstack/react-query";
import { readFileSync } from "node:fs";
import { afterEach, expect, it, vi } from "vitest";
import { startTestVite } from "../test-vite-server";
import { ownFontsQuery, withOwnFonts } from "./fonts";

const FONT = "/brand/fonts/acme-mono-regular.woff2";
// A monospaced face draws a row of narrow letters far wider than a fallback.
const BYTES = readFileSync(
  "../../packages/tokens/node_modules/@fontsource/ibm-plex-mono/files/ibm-plex-mono-latin-400-normal.woff2",
);

/** The api's /report-frame policy, as reportFramePolicy writes it. */
function framePolicy(origin: string): string {
  const literal = /"default-src 'none';[^"\n]+"/.exec(
    readFileSync("../api/src/spa/report-frame.ts", "utf8"),
  )?.[0];
  if (literal === undefined) throw new Error("Report frame policy missing");
  return literal
    .slice(1, -1)
    .replace("font-src ", `font-src ${origin}/brand/fonts/ `);
}

afterEach(() => {
  vi.unstubAllGlobals();
});

it("draws the project's own font in a report and a custom block under the frame's two real policies, which still refuse every request to the api", async () => {
  const asked: { path: string; frame: string | undefined }[] = [];
  const vite = await startTestVite({
    name: "own-fonts-test",
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        const url = request.url ?? "";
        if (url === FONT) {
          asked.push({ path: url, frame: request.headers.origin });
          response.setHeader("content-type", "font/woff2");
          response.setHeader("access-control-allow-origin", "null");
          response.end(BYTES);
        } else if (url === "/api/v1/reports") {
          asked.push({ path: url, frame: request.headers.origin });
          response.setHeader("access-control-allow-origin", "*");
          response.end("[]");
        } else if (url === "/report-frame") {
          response.setHeader("content-type", "text/html");
          response.setHeader(
            "content-security-policy",
            framePolicy(`http://${request.headers.host ?? ""}`),
          );
          response.end("<!doctype html><title>Report</title>");
        } else if (url.startsWith("/own-fonts?")) {
          response.setHeader("content-type", "text/html");
          const html = `<!doctype html><body><script type="module">
        import {QueryClient} from "@tanstack/react-query";
        import {mountReport} from "/src/reports/host.ts";
        import {ownFontsQuery, withOwnFonts} from "/src/reports/fonts.ts";
        import {blockDefinition} from "/src/pages/blocks/custom/index.tsx";
        import {blockPlugin} from "/src/pages/blocks/custom/bridge.ts";
        const asked = new URLSearchParams(location.search);
        const sample = '<p id="own" style="font:16px \\'Acme Mono\\', sans-serif;display:inline-block">iiiiiiiiiiiiiiiiiiii</p>';
        const face = {family: '"Acme Mono"', src: ${JSON.stringify(FONT)}, weight: "400", style: "normal"};
        const written = asked.get("kind") === "report"
          ? '<!doctype html><html><head><style>\\n@font-face {\\n  font-family: "Acme Mono";\\n  src: url("' + face.src + '");\\n  font-weight: 400;\\n  font-style: normal;\\n}\\n</style></head><body>' + sample + '</body></html>'
          : blockDefinition("document.body.innerHTML = " + JSON.stringify(sample), {tokens: {light: {"--mb-radius": "6px"}}, fonts: [], faces: [face]});
        const drawn = asked.get("fonts") === "own"
          ? withOwnFonts(written, await new QueryClient().query(ownFontsQuery(written)))
          : written;
        const frame = document.createElement("iframe");
        frame.src = "/report-frame";
        frame.onload = () => mountReport(frame.contentDocument.body, drawn, {}, "light", "Fonts", false, ${JSON.stringify(DEFAULT_NUMBER_BRAND)}, {plugins: [blockPlugin({filters: {}, parameter: null, width: "full"}, [], [])]});
        document.body.append(frame);
      </script>`;
          void server.transformIndexHtml(url, html).then((html) => {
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
    for (const kind of ["report", "block"])
      for (const fonts of ["own", "address"]) {
        asked.length = 0;
        const page = await launched.newPage();
        await page.goto(`${vite.origin}/own-fonts?kind=${kind}&fonts=${fonts}`);
        const drawing = page.frameLocator("iframe").frameLocator("iframe");
        await drawing.locator("#own").waitFor();
        const facts = await drawing.locator("#own").evaluate(async (own) => {
          await document.fonts.ready;
          const probe = document.createElement("p");
          probe.textContent = own.textContent;
          probe.style.cssText = "font:16px sans-serif;display:inline-block";
          document.body.append(probe);
          const reached = await fetch("/api/v1/reports").then(
            () => true,
            () => false,
          );
          return {
            wide:
              own.getBoundingClientRect().width >
              2 * probe.getBoundingClientRect().width,
            statuses: [...document.fonts].map((face) => face.status),
            origin: window.origin,
            reached,
          };
        });
        // The control: the same face at its address never loads in the frame.
        expect(facts, `${kind} ${fonts}`).toEqual({
          wide: fonts === "own",
          statuses: [fonts === "own" ? "loaded" : "error"],
          origin: "null",
          reached: false,
        });
        // The app reads the file, once; the frame asks the api for nothing.
        expect(asked, `${kind} ${fonts}`).toEqual(
          fonts === "own" ? [{ path: FONT, frame: undefined }] : [],
        );
        await page.close();
      }
  } finally {
    await browser?.close();
    await vite.close();
  }
}, 60_000);

it("reads only checked font file names, at most 16, and writes them only as base64", async () => {
  const fetched: string[] = [];
  vi.stubGlobal("fetch", (path: string, init?: RequestInit) => {
    fetched.push(path);
    expect(init?.redirect).toBe("error");
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    return Promise.resolve(
      path.includes("missing")
        ? new Response("no", { status: 404 })
        : path.includes("page")
          ? new Response("<!doctype html>", {
              headers: { "content-type": "text/html" },
            })
          : new Response(`");}</style><script>x</script>`, {
              headers: {
                "content-type": path.includes("parameter")
                  ? 'font/woff2;x="a,b)}<i>"'
                  : "font/woff2",
              },
            }),
    );
  });
  const client = new QueryClient();
  const read = async (definition: string) =>
    withOwnFonts(definition, await client.query(ownFontsQuery(definition)));

  const refused = [
    "https://attacker.example/brand/fonts/acme-400.woff2",
    "//attacker.example/brand/fonts/acme-400.woff2",
    "/brand/fonts/../brand.json",
    "/brand/fonts/acme%2D400.woff2",
    "/brand/fonts/acme-400.woff2?x=1",
    "/brand/fonts/acme-400.svg",
    "/api/v1/reports",
  ].map((path) => `@font-face{src:url("${path}")}`);
  expect(await read(refused.join(""))).toBe(refused.join(""));
  expect(fetched).toEqual([]);

  const written = await read(
    '@font-face{src:url("/brand/fonts/acme-400.woff2")}@font-face{src:url("/brand/fonts/missing-400.otf")}@font-face{src:url("/brand/fonts/page-400.ttf")}@font-face{src:url("/brand/fonts/parameter-400.woff2")}@font-face{src:url("/brand/fonts/other-400.otf")}',
  );
  // Whatever a file holds, only the base64 alphabet reaches the document.
  expect(written).toMatch(
    /^@font-face\{src:url\("data:font\/woff2;base64,[A-Za-z0-9+/]+=*"\)\}/,
  );
  // A file that is gone, or not typed as exactly the font its name says,
  // keeps its address and its fallback.
  expect(written).toContain('url("/brand/fonts/missing-400.otf")');
  expect(written).toContain('url("/brand/fonts/page-400.ttf")');
  expect(written).toContain('url("/brand/fonts/parameter-400.woff2")');
  expect(written).toContain('url("/brand/fonts/other-400.otf")');
  expect(written).not.toContain("<");

  fetched.length = 0;
  await read(
    Array.from(
      { length: 20 },
      (_, at) => `url("/brand/fonts/many-${String(at)}-400.woff2")`,
    ).join(),
  );
  expect(fetched).toHaveLength(16);

  // One large file named over and over is written 16 times, not every time.
  const repeated = await read('url("/brand/fonts/acme-400.woff2")'.repeat(200));
  expect(repeated.split("data:font/")).toHaveLength(17);
});
