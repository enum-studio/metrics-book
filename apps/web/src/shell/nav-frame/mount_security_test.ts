import type { HostOptions, Plugin } from "@holistics/anfra-sdk/host";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NO_LOOK } from "../../pages/blocks/custom/look";
import { flat, input } from "../nav-contract/fixture";
import { navObject } from "../nav-contract/nav-object";
import { framed } from "./fixture";
import { actOf, FRAME_TOOLS, mountNav, navDocument, navPlugin } from "./mount";

/*
 * What a project's navigation may ask of the page
 * (docs/specs/2026-12-23-parts-and-templates.md, D4): an entry, a tool, a fold or
 * a team of the object it was given, and nothing that reads or sends data.
 */

const built = vi.hoisted(() => ({ options: [] as unknown[] }));
vi.mock("@holistics/anfra-sdk/host", async (actual) => {
  const sdk = await actual<typeof import("@holistics/anfra-sdk/host")>();
  return {
    ...sdk,
    createHost: (options: HostOptions) => {
      built.options.push(options);
      return sdk.createHost(options);
    },
  };
});

const nav = navObject(input({ path: "/pages/products/stock" }));
const team = navObject(input({ team: "supply" }));
const content = { nav: framed(nav), icons: {} };
const asked = {
  act: vi.fn(),
  failed: vi.fn(),
  started: vi.fn(),
  drawn: vi.fn(),
  point: vi.fn(),
  escape: vi.fn(),
};
beforeEach(() => {
  built.options.length = 0;
  vi.clearAllMocks();
});

const callsOf = (plugins: readonly Plugin[]) =>
  plugins.flatMap(({ name, host }) =>
    Object.keys(host?.calls ?? {}).map((call) => `${name}.${call}`),
  );

describe("the frame's host", () => {
  it("answers an ask and a key, and no query, export, record or action", () => {
    const outer = document.body.appendChild(document.createElement("iframe"));
    const body = outer.contentDocument?.body;
    if (body === undefined) throw new Error("No frame document");
    const mounted = mountNav(
      outer,
      body,
      navDocument("", NO_LOOK),
      "light",
      content,
      asked,
    );
    const [options] = built.options as HostOptions[];
    expect(built.options).toHaveLength(1);
    expect(callsOf(options?.plugins ?? [])).toEqual(["nav.act", "nav.key"]);
    expect(options?.commands).toBeUndefined();
    expect(options?.tabs).toBeUndefined();
    expect(options?.allowOrigins).toBeUndefined();
    expect(options?.captureConsole).toBe(false);
    expect(mounted.frame.getAttribute("sandbox")).toBe("allow-scripts");
    mounted.unmount();
    outer.remove();
  });

  it("holds the script to a policy with no network and no library", () => {
    const html = navDocument("", NO_LOOK);
    const policy = /Content-Security-Policy" content="([^"]*)"/u.exec(
      html,
    )?.[1];
    expect(policy?.split("; ")).toEqual([
      "default-src 'none'",
      "script-src 'unsafe-inline'",
      "style-src https://cdn.jsdelivr.net 'unsafe-inline'",
      "font-src https://cdn.jsdelivr.net data:",
      "img-src data:",
      "connect-src 'none'",
      "frame-src 'none'",
      "object-src 'none'",
      "form-action 'none'",
      "base-uri 'none'",
    ]);
    // The policy stands before the script it holds.
    expect(html.indexOf("Content-Security-Policy")).toBeLessThan(
      html.indexOf("<script>"),
    );
  });

  it("lets neither the script nor a name end the element it stands in", () => {
    const ends = "</script><img src=x>";
    expect(navDocument(ends, NO_LOOK)).not.toContain(ends);
    const { plugin } = navPlugin(
      { nav: { ...content.nav, no_team: ends }, icons: {} },
      asked,
      document.body,
    );
    expect(plugin.frame?.setup).not.toContain(ends);
  });

  it("does nothing for an ask or a key without a press", () => {
    const { plugin } = navPlugin(content, asked, document.body);
    const handler = (name: string) => {
      const call = plugin.host?.calls?.[name];
      if (typeof call !== "object") throw new Error(`No call ${name}`);
      return call.handler as (request: unknown) => unknown;
    };
    vi.stubGlobal("navigator", { userActivation: { isActive: true } });
    const heard = vi.fn();
    window.addEventListener("keydown", heard);
    try {
      // The browser counts a gesture, but no press was heard in this frame.
      expect(handler("act")({ do: "go", id: "home" })).toBe(false);
      for (const key of ["/", "[", "k", "Escape", "Enter", "constructor", null])
        expect(handler("key")(key)).toBe(false);
      expect(asked.act).not.toHaveBeenCalled();
      expect(asked.escape).not.toHaveBeenCalled();
      expect(heard).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener("keydown", heard);
      vi.unstubAllGlobals();
    }
  });
});

describe("an ask", () => {
  it("opens every entry of the object that has an address", () => {
    for (const entry of flat(nav.entries).filter(({ href }) => href))
      expect(actOf(nav, { do: "go", id: entry.id })).toEqual({
        do: "go",
        entry,
        tab: false,
      });
  });

  it.each([
    ["an entry it was not given", { do: "go", id: "page:finance/salaries" }],
    ["a group, which has no address", { do: "go", id: "group:Everyone" }],
    ["an address", { do: "go", id: "https://example.com" }],
    ["an address beside the id", { do: "go", href: "https://example.com" }],
    ["an inherited name", { do: "go", id: "constructor" }],
    ["a tool it was not given", { do: "tool", id: "settings" }],
    ["a team it was not given", { do: "team", id: "board" }],
    ["a fold of what does not fold", { do: "fold", id: "home", open: true }],
    ["a fold with no answer", { do: "fold", id: "group:Everyone" }],
    ["a width with no answer", { do: "compact", compact: "yes" }],
    ["another act", { do: "query", id: "home" }],
    ["no act", "home"],
    ["nothing", null],
  ])("refuses %s", (_what, request) => {
    expect(actOf(nav, request)).toBeUndefined();
  });

  it("chooses a team of the list, or none", () => {
    expect(actOf(team, { do: "team", id: "supply" })).toEqual({
      do: "team",
      id: "supply",
    });
    expect(actOf(team, { do: "team", id: "" })).toEqual({ do: "team", id: "" });
    expect(
      actOf({ ...team, teams: [] }, { do: "team", id: "" }),
    ).toBeUndefined();
  });

  it("folds the column only where there is one", () => {
    const request = { do: "compact", compact: true };
    expect(actOf(nav, request)).toEqual(request);
    expect(actOf({ ...nav, place: "top" }, request)).toBeUndefined();
    expect(actOf({ ...nav, place: "menu" }, request)).toBeUndefined();
  });

  it("goes home where the brand leads, also with Home hidden, and not when it is off", () => {
    const hidden = { ...nav, entries: [] };
    expect(actOf(hidden, { do: "go", id: "home" })).toMatchObject({
      entry: { href: "/" },
    });
    expect(
      actOf(
        { ...hidden, brand: { name: "Example Shop" } },
        { do: "go", id: "home" },
      ),
    ).toBeUndefined();
  });
});

it("gives a drawing no tool that writes, signs out or changes access", () => {
  // After a press the script chooses which of these happens. Add a name here
  // only for something that does no more than open or show.
  expect(FRAME_TOOLS).toEqual([
    "search",
    "alerts",
    "help",
    "new_section",
    "settings",
    "theme",
  ]);
  const nav = framed(navObject(input()));
  expect(actOf(nav, { do: "tool", id: "sign_out" })).toBeUndefined();
  expect(actOf(nav, { do: "settings" })).toBeUndefined();
});
