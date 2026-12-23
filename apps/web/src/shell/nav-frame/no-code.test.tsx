import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { meQuery } from "../theme";
import { shellQuery } from "../../pages/data";
import { close, openAt, SHELL } from "../../pages/test-open";
import { useDialogs } from "../dialog-test";
import { ownParts } from "./fixture";

/*
 * The code that draws a project's navigation is loaded when it is needed. When
 * it does not load, ours stands in and an administrator is told
 * (docs/specs/2026-12-23-parts-and-templates.md, D4).
 */

vi.mock("./own", () => {
  throw new Error("The code did not load");
});

useDialogs();
beforeEach(() => {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: query.includes("1024"),
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  }));
});
afterEach(() => {
  close();
  vi.unstubAllGlobals();
  localStorage.clear();
});

it.each(["side", "top"] as const)(
  "draws ours at the side for a drawing at the %s, and says so",
  async (place) => {
    await openAt("/", (client) => {
      client.setQueryData(shellQuery.queryKey, {
        ...structuredClone(SHELL),
        parts: ownParts({ place }),
      });
      client.setQueryData(meQuery.queryKey, (me) =>
        me === undefined ? me : { ...me, may_admin: true },
      );
    });
    await expect
      .poll(() => document.querySelector("aside[aria-label=Navigation]"))
      .not.toBeNull();
    expect(document.querySelector("header.top-nav")).toBeNull();
    await expect
      .poll(() => document.querySelector("[role=status]")?.textContent)
      .toContain("did not start");
    // No screen names a command.
    expect(document.querySelector("[role=status]")?.textContent).not.toContain(
      "mb ",
    );
    expect(document.querySelector("[data-nav-frame]")).toBeNull();
  },
);
