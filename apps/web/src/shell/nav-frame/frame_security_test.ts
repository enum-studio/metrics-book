import { expect, it } from "vitest";
import { input } from "../nav-contract/fixture";
import { navObject } from "../nav-contract/nav-object";
import { framed } from "./fixture";
import { withNavFrame } from "./frame-browser";

/*
 * A project's navigation in a real browser: what it may do without the reader's
 * press, with one, and with the keyboard; and that no request leaves its frame
 * (docs/specs/2026-12-23-parts-and-templates.md, D4).
 */

const CONTENT = {
  nav: framed(navObject(input({ path: "/pages/products/stock" }))),
  icons: {},
};
/** What the host was asked to do, without the frame's own reports. */
const acts = (asked: unknown[]) =>
  (asked as unknown[][]).filter(
    ([name]) => !["started", "drawn", "point"].includes(String(name)),
  );

const SCRIPT = `
  const say = (name, value) => console.log("nav " + name + ": " + JSON.stringify(value));
  const add = (tag, text, entry) => {
    const element = document.createElement(tag);
    element.textContent = text;
    if (entry !== undefined) element.dataset.mbEntry = entry;
    return document.body.appendChild(element);
  };
  add("a", "Home", "home");
  add("div", "Goals", "resource:goals");
  add("a", "Secret", "page:finance/salaries");
  add("button", "Twice").onclick = async () => say("twice", [await mb.go("home"), await mb.go("resource:goals"), await mb.tool("search")]);
  add("input", "");
  const all = async () => [await mb.go("home"), await mb.tool("search"), await mb.fold("group:Everyone", false), await mb.compact(true), await mb.team("supply")];
  addEventListener("message", async ({ data }) => { if (data === "ask") say("asked", await all()); });
  document.querySelector("a").click();
  document.querySelector("a").dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerType: "mouse" }));
  document.querySelector("a").dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "Enter" }));
  for (const key of ["/", "[", "Escape"]) document.body.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key }));
  all().then(answers => say("load", answers));
  const raw = (id, name) => new Promise((resolve) => {
    addEventListener("message", ({ data }) => { if (data?.type === "anfra:result" && data.id === id) resolve(data.ok || data.error.message); });
    parent.postMessage({ type: "anfra:call", id, name, request: {} }, "*");
  });
  (async () => {
    const answers = [];
    for (const [index, name] of ["core.submitQuery", "export.query", "block.action", "block.records"].entries()) answers.push(await raw(9000 + index, name));
    say("calls", answers);
    const sent = await Promise.allSettled([fetch("__ORIGIN__/reached/fetch"), import("__ORIGIN__/reached/import.js"), navigator.sendBeacon("__ORIGIN__/reached/beacon", "x") || Promise.reject()]);
    say("sent", sent.map(({ status }) => status).slice(0, 2));
  })();
  const image = document.body.appendChild(new Image());
  image.src = "__ORIGIN__/reached/image.png";
  const form = document.body.appendChild(document.createElement("form"));
  form.action = "__ORIGIN__/reached/form";
  try { form.submit(); } catch { /* the sandbox */ }
`;

it("acts only on the reader's own press in the frame, one act for a press", async () => {
  await withNavFrame(
    SCRIPT,
    CONTENT,
    async ({ page, said, asked, reached }) => {
      await expect
        .poll(() => said.some((line) => line.startsWith("nav load: ")))
        .toBe(true);
      await expect
        .poll(() => said.some((line) => line.startsWith("nav sent: ")))
        .toBe(true);
      expect(said).toContain("nav load: [false,false,false,false,false]");
      expect(said.find((line) => line.startsWith("nav calls: "))).toBe(
        `nav calls: ${JSON.stringify(
          [
            "core.submitQuery",
            "export.query",
            "block.action",
            "block.records",
          ].map((name) => `Nothing on this host answers '${name}'.`),
        )}`,
      );
      expect(said).toContain('nav sent: ["rejected","rejected"]');
      // Its own events and calls did nothing, and nothing left the frame.
      expect(acts(await asked())).toEqual([]);
      expect(reached).toEqual([]);

      const inside = page.frameLocator("#outer").frameLocator("iframe");
      await inside.getByRole("button", { name: "Twice" }).click();
      await expect.poll(() => said).toContain("nav twice: [true,false,false]");
      expect(acts(await asked())).toEqual([["go", "home"]]);

      // A press beside the frame gives it nothing.
      await page.locator("#before").click();
      await inside.locator("body").evaluate(() => {
        // "/" is the frame's own origin, opaque as it is.
        window.postMessage("ask", "/");
      });
      await expect
        .poll(() => said)
        .toContain("nav asked: [false,false,false,false,false]");

      // An entry it was not given is no link, and a press on it opens nothing.
      expect(
        await inside
          .getByText("Secret")
          .evaluate((link) => link.hasAttribute("href")),
      ).toBe(false);
      await inside.getByText("Secret").click();
      // The runtime makes the links of the others.
      expect(await inside.getByText("Home").getAttribute("href")).toBe("/");
      await inside.getByRole("link", { name: "Goals" }).click();
      await expect
        .poll(async () => acts(await asked()))
        .toEqual([
          ["go", "home"],
          ["go", "resource:goals"],
        ]);
    },
  );
}, 60_000);

it("is used with the keyboard, and hands our keys to the page", async () => {
  await withNavFrame(
    SCRIPT,
    CONTENT,
    async ({ page, drawing, said, asked }) => {
      await expect
        .poll(() => said.some((line) => line.startsWith("nav load: ")))
        .toBe(true);
      await page.locator("#before").focus();
      // The host's stop, then the first link.
      await page.keyboard.press("Tab");
      await page.keyboard.press("Tab");
      expect(
        await drawing.evaluate(() => document.activeElement?.textContent),
      ).toBe("Home");
      await page.keyboard.press("Enter");
      await expect
        .poll(async () => acts(await asked()))
        .toEqual([["go", "home"]]);
      await page.keyboard.press("Tab");
      // One press does one thing, so each is answered before the next.
      for (const [index, key] of [
        "Enter",
        "[",
        "/",
        "ControlOrMeta+k",
        "Escape",
      ].entries()) {
        await page.keyboard.press(key);
        await expect
          .poll(async () => acts(await asked()).length)
          .toBe(index + 2);
      }
      // Another key of the page's is not handed on.
      await page.keyboard.press("g");
      await expect
        .poll(async () => acts(await asked()))
        .toEqual([
          ["go", "home"],
          ["go", "resource:goals"],
          ["key", "[", false],
          ["key", "/", false],
          ["key", "k", true],
          ["escape"],
        ]);
      // What a person types into a field of the script is not a key of the page's.
      await page
        .frameLocator("#outer")
        .frameLocator("iframe")
        .locator("input")
        .click();
      await page.keyboard.press("/");
      await page.waitForTimeout(300);
      expect(acts(await asked())).toHaveLength(6);
    },
  );
}, 60_000);

it.each([
  ["throws at its start", "throw new Error('broken')"],
  ["does not parse", "const = 1"],
  ["throws as it draws", "mb.onNav(() => { throw new Error('broken'); })"],
  ["refuses a promise", "void Promise.reject(new Error('broken'))"],
  ["draws later and fails", "mb.onNav(async () => { await 1; null.x; })"],
])(
  "tells the host of a script that %s",
  async (_what, script) => {
    await withNavFrame(script, CONTENT, async ({ asked }) => {
      await expect
        .poll(async () => acts(await asked()))
        .toContainEqual(["failed"]);
    });
  },
  60_000,
);

it("refuses a stylesheet of a package the brand does not pin", async () => {
  await withNavFrame(
    "document.body.append('Drawn');",
    CONTENT,
    async ({ drawing }) => {
      const blocked = await drawing.evaluate(
        () =>
          new Promise<string>((done) => {
            document.addEventListener(
              "securitypolicyviolation",
              (event) => {
                done(event.blockedURI);
              },
              { once: true },
            );
            const link = document.createElement("link");
            link.rel = "stylesheet";
            link.href = "https://cdn.jsdelivr.net/npm/other@1.0.0/index.css";
            document.head.append(link);
          }),
      );
      expect(blocked).toContain("cdn.jsdelivr.net");
    },
  );
});

it("says when it has drawn, and not before", async () => {
  await withNavFrame(
    `document.body.append(document.createElement("div")); window.draw = () => { document.body.append("Drawn"); };`,
    CONTENT,
    async ({ page, drawing, asked }) => {
      await page.waitForTimeout(300);
      expect(await asked()).not.toContainEqual(["drawn", true]);
      await drawing.evaluate(() => {
        (Reflect.get(window, "draw") as () => void)();
      });
      await expect.poll(asked).toContainEqual(["drawn", true]);
    },
  );
}, 60_000);

it("gives the script the object, and tells it of a change", async () => {
  await withNavFrame(
    // A title loses double spaces, so what the script reads goes through JSON.
    `const kept = Anfra.nav;
    mb.onNav((nav) => {
      document.title = JSON.stringify([nav === Anfra.nav, nav === kept, kept.place, nav.panel?.id, nav.settings.size, mb.width, mb.height]);
      document.body.textContent = nav.no_team;
    });`,
    CONTENT,
    async ({ page, drawing }) => {
      const titled = (place: string, width: number) =>
        JSON.stringify([true, true, place, null, 256, width, 600]);
      await expect.poll(() => drawing.title()).toBe(titled("side", 300));
      await page.evaluate(
        (next) => {
          (
            Reflect.get(window, "mounted") as {
              send: (content: unknown) => void;
            }
          ).send(next);
        },
        {
          nav: { ...CONTENT.nav, place: "top", no_team: "All teams" },
          icons: {},
        },
      );
      await expect.poll(() => drawing.title()).toBe(titled("top", 300));
      expect(await drawing.locator("body").textContent()).toBe("All teams");
      await page.locator("#outer").evaluate((frame) => {
        frame.style.width = "400px";
      });
      await expect.poll(() => drawing.title()).toBe(titled("top", 400));
    },
  );
}, 60_000);
