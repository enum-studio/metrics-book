import type * as Sdk from "@holistics/anfra-sdk/host";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NO_LOOK } from "../pages/blocks/custom/look";
import { input } from "../shell/nav-contract/fixture";
import { navObject } from "../shell/nav-contract/nav-object";
import { framed } from "../shell/nav-frame/fixture";
import { navDocument } from "../shell/nav-frame/mount";
import { mountNav } from "./nav-host";

/*
 * What the host of a project's navigation answers
 * (docs/specs/2026-12-23-parts-and-templates.md, D4): an ask and a key, and
 * nothing that reads or sends data.
 */

const built = vi.hoisted(() => ({ options: [] as unknown[] }));
vi.mock("@holistics/anfra-sdk/host", async (actual) => {
  const sdk = await actual<typeof Sdk>();
  return {
    ...sdk,
    createHost: (options: Sdk.HostOptions) => {
      built.options.push(options);
      return sdk.createHost(options);
    },
  };
});

const content = {
  nav: framed(navObject(input({ path: "/pages/products/stock" }))),
  icons: {},
};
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

const callsOf = (plugins: readonly Sdk.Plugin[]) =>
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
    const [options] = built.options as Sdk.HostOptions[];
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
});
