import {
  chromium,
  type Browser,
  type Frame,
  type Page,
} from "@playwright/test";
import { startTestVite } from "../../test-vite-server";
import type { FrameContent } from "./mount";

/*
 * A page that mounts one script as the app does, in a real browser. What the
 * host is asked goes in `window.asked`, what the script says to the console.
 * `__ORIGIN__` in the script is the server's, which notes what reaches it.
 */

/** The policy GET /nav-frame answers with (apps/api/src/spa). */
export const NAV_FRAME_POLICY =
  "default-src 'none'; script-src 'unsafe-inline'; style-src https://cdn.jsdelivr.net 'unsafe-inline'; font-src https://cdn.jsdelivr.net data:; img-src data:; connect-src 'none'; frame-src 'none'; object-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors 'self'";

export async function withNavFrame(
  script: string,
  content: FrameContent,
  run: (opened: {
    page: Page;
    /** The document the script runs in. */
    drawing: Frame;
    said: string[];
    asked: () => Promise<unknown[]>;
    reached: string[];
  }) => Promise<void>,
) {
  const reached: string[] = [];
  const vite = await startTestVite({
    name: "nav-frame-test",
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        const url = request.url ?? "";
        if (url.startsWith("/reached")) {
          reached.push(url);
          response.end("reached");
        } else if (url === "/nav-frame") {
          response.setHeader("content-type", "text/html");
          response.setHeader("content-security-policy", NAV_FRAME_POLICY);
          response.end("<!doctype html><title>Navigation</title>");
        } else if (url === "/") {
          response.setHeader("content-type", "text/html");
          const html = `<!doctype html><body>
      <button id="before">Before</button>
      <iframe id="outer" src="/nav-frame" style="width:300px;height:600px;border:0"></iframe>
      <button id="after">After</button>
      <script type="module">
        import {mountNav, navDocument} from "/src/shell/nav-frame/mount.ts";
        import {NO_LOOK} from "/src/pages/blocks/custom/look.ts";
        window.asked = [];
        window.addEventListener("keydown", event => { if (!event.isTrusted) window.asked.push(["key", event.key, event.metaKey]); });
        const tell = name => value => { window.asked.push(value === undefined ? [name] : [name, value]); };
        const outer = document.getElementById("outer");
        const start = () => {
          window.mounted = mountNav(outer, outer.contentDocument.body, navDocument(${JSON.stringify(script.replaceAll("__ORIGIN__", `http://${request.headers.host ?? ""}`)).replaceAll("<", "\\u003c")}, NO_LOOK), "light", ${JSON.stringify(content).replaceAll("<", "\\u003c")},
            {act: act => tell(act.do)(act.entry?.id ?? act.tool?.id ?? act.id ?? act.compact), failed: tell("failed"), started: tell("started"), drawn: tell("drawn"), point: tell("point"), escape: tell("escape")});
        };
        if (outer.contentDocument?.title === "Navigation" && outer.contentDocument.readyState === "complete") start();
        else outer.addEventListener("load", start, {once: true});
      </script>`;
          void server.transformIndexHtml(url, html).then((page) => {
            response.end(page);
          }, next);
        } else next();
      });
    },
  });
  let browser: Browser | undefined;
  try {
    browser = await chromium.launch();
    const page = await browser.newPage();
    const said: string[] = [];
    page.on("console", (message) => {
      said.push(message.text());
    });
    await page.goto(vite.origin);
    const asked = () =>
      page.evaluate((): unknown[] => Reflect.get(window, "asked") as unknown[]);
    await page.waitForFunction(() =>
      (Reflect.get(window, "asked") as unknown[][] | undefined)?.some(
        ([name]) => name === "started",
      ),
    );
    const drawing = page
      .frames()
      .find((frame) => frame.parentFrame()?.parentFrame() != null);
    if (drawing === undefined) throw new Error("No drawing frame");
    await run({ page, drawing, said, asked, reached });
  } finally {
    await browser?.close();
    await vite.close();
  }
}
