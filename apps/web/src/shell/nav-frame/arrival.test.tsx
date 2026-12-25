import { act } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { NO_LOOK } from "../../pages/blocks/custom/look";
import { shellQuery } from "../../pages/data";
import { close, openAt, SHELL } from "../../pages/test-open";
import { useDialogs } from "../dialog-test";
import { ownParts } from "./fixture";
import type * as Blocks from "../../pages/blocks/custom/index";

/*
 * A frame, fonts or brand pictures that never arrive would leave the column
 * empty: after 20 seconds ours stands there
 * (docs/specs/2026-12-23-parts-and-templates.md, D4).
 */

// The project's fonts never arrive.
vi.mock("../../pages/blocks/custom/index", async (actual) => ({
  ...(await actual<typeof Blocks>()),
  useFrameLook: () => ({
    brandError: null,
    look: NO_LOOK,
    fonts: undefined,
  }),
}));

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
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
});

it("draws ours when the drawing's fonts have not arrived in 20 seconds", async () => {
  const timers = vi.spyOn(window, "setTimeout");
  await openAt("/", (client) => {
    client.setQueryData(shellQuery.queryKey, {
      ...structuredClone(SHELL),
      parts: ownParts(),
    });
  });
  const limit = () => timers.mock.calls.find(([, after]) => after === 20_000);
  await expect.poll(limit).toBeDefined();
  const frame = () => document.querySelector("[data-nav-frame]");
  expect(frame()).not.toBeNull();

  await act(async () => {
    (limit()?.[0] as () => void)();
    await Promise.resolve();
  });

  await expect.poll(frame).toBeNull();
  await expect
    .poll(() => document.querySelector("[data-settings-link]"))
    .not.toBeNull();
});
