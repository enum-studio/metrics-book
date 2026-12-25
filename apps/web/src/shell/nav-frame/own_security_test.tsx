import { act } from "react";
import type { QueryClient } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { api } from "../../api/client";
import { shellQuery, type Shell } from "../../pages/data";
import { close, openAt, SHELL } from "../../pages/test-open";
import { useDialogs } from "../dialog-test";
import type { NavEntry, NavObject } from "../nav-contract/types";
import type { NavHost } from "../nav-templates/host";
import { meQuery } from "../theme";
import { viewingQuery } from "../viewing";
import { OWN, ownParts } from "./fixture";
import { forgetJudgement, hungBefore, noteStart } from "./hang";

/*
 * The frame of a project's navigation is made for one person, one access, one
 * view and one script, and ours stands in its place once it has failed
 * (docs/specs/2026-12-23-parts-and-templates.md, D4).
 */

const frames = vi.hoisted(() => ({
  made: 0,
  loaded: 0,
  given: undefined as undefined | { nav: NavObject; mb: NavHost },
}));
vi.mock("./frame", async () => {
  const { useState } = await import("react");
  frames.loaded += 1;
  return {
    NavFrame: ({
      nav,
      mb,
      onFail,
    }: {
      nav: NavObject;
      mb: NavHost;
      onFail: () => void;
    }) => {
      const [number] = useState(() => (frames.made += 1));
      frames.given = { nav, mb };
      return (
        <button type="button" data-drawing={number} onClick={onFail}>
          Drawing
        </button>
      );
    },
  };
});

useDialogs();
let wide = true;
beforeEach(() => {
  wide = true;
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: query.includes("1024") && wide,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  }));
});
afterEach(() => {
  close();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
  sessionStorage.removeItem("mb-nav-starting");
  vi.useRealTimers();
  forgetJudgement();
});

const drawing = () =>
  document.querySelector<HTMLElement>("[data-drawing]")?.dataset["drawing"];
const shellWith = (parts: Shell["parts"]): Shell => ({
  ...structuredClone(SHELL),
  parts,
});
const chosen = (parts: Shell["parts"], path = "/") =>
  openAt(path, (client) => {
    client.setQueryData(shellQuery.queryKey, shellWith(parts));
  });
const change = async (run: () => unknown) => {
  await act(async () => {
    run();
    await Promise.resolve();
  });
};
const person = (client: QueryClient, more: object) => {
  client.setQueryData(meQuery.queryKey, (me) =>
    me === undefined ? me : { ...me, ...more },
  );
};

it("loads nothing of it for a project without a drawing of its own", async () => {
  const before = frames.loaded;
  await chosen({ nav: { template: "side", hide: [], order: [] } });
  expect(drawing()).toBeUndefined();
  expect(document.querySelector("[data-nav-frame]")).toBeNull();
  expect(frames.loaded).toBe(before);
  expect(localStorage.getItem("mb-nav-template")).toBeNull();
});

it("makes the frame again for another person, access, view or script, and for nothing else", async () => {
  const { client } = await chosen(ownParts());
  await expect.poll(drawing).toBeDefined();
  let last = drawing();
  const again = async (run: () => unknown) => {
    await change(run);
    await expect.poll(drawing).not.toBe(last);
    expect(drawing()).toBeDefined();
    last = drawing();
  };
  await change(() => {
    person(client, { theme: "dark" });
  });
  expect(drawing()).toBe(last);
  await again(() => {
    person(client, { access_version: "v2" });
  });
  await again(() => {
    person(client, { id: "another" });
  });
  await again(() =>
    client.setQueryData(viewingQuery.queryKey, {
      actor: { id: "a", name: "Admin", email: "admin@example.com" },
      target: { id: "t", name: "Target", email: "target@example.com" },
      remaining_seconds: 600,
    } as unknown as null),
  );
  // The minutes left run down on every check: that is no other view.
  await change(() =>
    client.setQueryData(viewingQuery.queryKey, {
      actor: { id: "a", name: "Admin", email: "admin@example.com" },
      target: { id: "t", name: "Target", email: "target@example.com" },
      remaining_seconds: 570,
    } as unknown as null),
  );
  expect(drawing()).toBe(last);
  await again(() =>
    client.setQueryData(
      shellQuery.queryKey,
      shellWith(ownParts({ code: { text: "1", sha256: "b".repeat(64) } })),
    ),
  );
});

it.each(["side", "top"] as const)(
  "puts ours at the side when a drawing at the %s fails, until its script changes",
  async (place) => {
    const { client } = await chosen(ownParts({ place }));
    await expect.poll(drawing).toBeDefined();
    await change(() => {
      document.querySelector<HTMLElement>("[data-drawing]")?.click();
    });
    expect(drawing()).toBeUndefined();
    await expect
      .poll(() =>
        document.querySelector(
          "aside[aria-label=Navigation] [data-settings-link]",
        ),
      )
      .not.toBeNull();
    expect(document.querySelector("header.top-nav")).toBeNull();
    // The column is there, so its shortcut is too, whatever the project chose.
    const collapsed = () =>
      document.querySelector("aside[aria-label=Navigation][data-compact]");
    const press = () =>
      change(() => {
        document.body.dispatchEvent(
          new KeyboardEvent("keydown", { key: "[", bubbles: true }),
        );
      });
    await press();
    await expect.poll(collapsed).not.toBeNull();
    await press();
    await expect.poll(collapsed).toBeNull();
    await change(() =>
      client.setQueryData(
        shellQuery.queryKey,
        shellWith(
          ownParts({ place, code: { text: "2", sha256: "c".repeat(64) } }),
        ),
      ),
    );
    await expect.poll(drawing).toBeDefined();
  },
);

it("draws the account button itself, beside the frame and never in it", async () => {
  await chosen(ownParts());
  await expect.poll(drawing).toBeDefined();
  const column = document.querySelector("aside[aria-label=Navigation]");
  expect(column?.querySelector("[data-settings-link]")).not.toBeNull();
  expect(column?.querySelector("[data-help-link]")).toBeNull();
});

it("makes no frame below 1024 px until the menu is opened", async () => {
  wide = false;
  await chosen(ownParts());
  expect(drawing()).toBeUndefined();
  const menu = document.querySelector<HTMLElement>(
    '[aria-label="Open the navigation"]',
  );
  await change(() => menu?.click());
  await expect.poll(drawing).toBeDefined();
  expect(
    document.querySelector("dialog [aria-label='Close the navigation']"),
  ).not.toBeNull();
});

it("keeps the space it took for the next load", async () => {
  await chosen(ownParts({ place: "top", size: 72 }));
  await expect
    .poll(() => localStorage.getItem("mb-nav-template"))
    .toBe("own:top:72");
});

const said = () =>
  [...document.querySelectorAll("[role=status]")].some((each) =>
    each.textContent.includes("did not start"),
  );

it("draws ours after a start that never ended, and tells an administrator alone", async () => {
  // What a frozen tab leaves behind when it is reloaded.
  noteStart(OWN.code.sha256);
  const before = frames.made;
  const { client } = await chosen(ownParts());
  await expect
    .poll(() => document.querySelector("[data-settings-link]"))
    .not.toBeNull();
  expect(drawing()).toBeUndefined();
  expect(frames.made).toBe(before);
  expect(said()).toBe(false);
  await change(() => {
    person(client, { may_admin: true });
  });
  await expect.poll(said).toBe(true);
  await change(() =>
    client.setQueryData(
      shellQuery.queryKey,
      shellWith(ownParts({ code: { text: "2", sha256: "d".repeat(64) } })),
    ),
  );
  await expect.poll(drawing).toBeDefined();
  expect(said()).toBe(false);
});

it.each(["pagehide", "visibilitychange"])(
  "counts no hang for a page left or put away before it had drawn (%s)",
  (event) => {
    noteStart("script");
    (event === "pagehide" ? window : document).dispatchEvent(new Event(event));
    forgetJudgement();

    expect(hungBefore("script")).toBe(false);
  },
);

it("reads another tab's start as a hang only once it is old", () => {
  const other = "mb-nav-starting:other";
  localStorage.setItem(other, `script ${String(Date.now())}`);
  expect(hungBefore("script")).toBe(false);
  forgetJudgement();
  localStorage.setItem(other, `script ${String(Date.now() - 60_000)}`);
  expect(hungBefore("script")).toBe(true);
  forgetJudgement();
  expect(hungBefore("another")).toBe(false);
});

it("never clears the note another tab left, when this one draws or is left", () => {
  const other = "mb-nav-starting:other";
  const hung = `script ${String(Date.now() - 60_000)}`;
  localStorage.setItem(other, hung);
  noteStart("script")("ran");
  noteStart("script");
  window.dispatchEvent(new Event("pagehide"));
  expect(localStorage.getItem(other)).toBe(hung);
  expect(localStorage.length).toBe(1);
});

/** Whether the next page load shows ours. */
const nextLoad = () => {
  forgetJudgement();
  return hungBefore("script");
};

it("costs one load for one tab that was closed while its drawing started", () => {
  localStorage.setItem(
    "mb-nav-starting:other",
    `script ${String(Date.now() - 60_000)}`,
  );
  expect(nextLoad()).toBe(true);
  expect(nextLoad()).toBe(false);
  expect(nextLoad()).toBe(false);
});

it("keeps ours for a day after two hangs in a row, then tries again", () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  // A start that hangs, and the reload of that tab.
  noteStart("script");
  expect(nextLoad()).toBe(true);
  expect(nextLoad()).toBe(false);
  noteStart("script");
  expect(nextLoad()).toBe(true);
  expect(nextLoad()).toBe(true);
  vi.setSystemTime(Date.now() + 23 * 60 * 60 * 1000);
  expect(nextLoad()).toBe(true);
  vi.setSystemTime(Date.now() + 2 * 60 * 60 * 1000);
  expect(nextLoad()).toBe(false);
  // One more hang after the day is one again.
  noteStart("script");
  expect(nextLoad()).toBe(true);
  expect(nextLoad()).toBe(false);
});

it("counts tabs that were closed at once as one hang", () => {
  const started = Date.now() - 60_000;
  localStorage.setItem("mb-nav-starting:one", `script ${String(started)}`);
  expect(nextLoad()).toBe(true);
  // A second tab's note, found by a later load, from before that was counted.
  localStorage.setItem("mb-nav-starting:two", `script ${String(started + 1)}`);
  expect(nextLoad()).toBe(false);
  expect(nextLoad()).toBe(false);
});

it.each(["ran", "pagehide"])(
  "keeps the tab's own key only while a drawing starts, which the preview reads (%s)",
  (end) => {
    const ended = noteStart("script");
    expect(sessionStorage.getItem("mb-nav-starting")).not.toBeNull();
    if (end === "ran") ended("ran");
    else window.dispatchEvent(new Event("pagehide"));
    expect(sessionStorage.getItem("mb-nav-starting")).toBeNull();
  },
);

it("starts the count again once a drawing has run", () => {
  noteStart("script");
  expect(nextLoad()).toBe(true);
  noteStart("script")("ran");
  noteStart("script");
  expect(nextLoad()).toBe(true);
  expect(nextLoad()).toBe(false);
});

it.each(["me", "viewing"] as const)(
  "draws ours, and keeps it, when %s cannot be read",
  async (read) => {
    const query = read === "me" ? meQuery : viewingQuery;
    vi.spyOn(api, "GET").mockRejectedValue(new Error("It is down."));
    await openAt("/", (client) => {
      client.setQueryData(shellQuery.queryKey, shellWith(ownParts()));
      client.removeQueries({ queryKey: query.queryKey });
      client.setQueryDefaults(query.queryKey, {
        enabled: true,
        retry: false,
      });
    });
    const ours = () =>
      document.querySelector(
        "aside[aria-label=Navigation]:not([data-compact])",
      );
    await expect.poll(ours).not.toBeNull();
    const drawn = ours();
    await act(() => new Promise((done) => setTimeout(done, 200)));
    expect(drawn?.isConnected).toBe(true);
    expect(drawing()).toBeUndefined();
  },
);

it("folds a section of Guides, as every group the drawing is told is open", async () => {
  await openAt("/", (client) => {
    client.setQueryData(shellQuery.queryKey, {
      ...shellWith(ownParts()),
      guides: [
        {
          key: "start",
          title: "Get started",
          pages: [
            {
              path: "help/find-your-way",
              title: "Find your way",
              subtitle: "Where things are.",
              screens: [],
              reading_minutes: 2,
              core: true,
            },
          ],
        },
      ],
    });
  });
  const section = () => {
    const find = (entries: readonly NavEntry[]): NavEntry | undefined =>
      entries.reduce<NavEntry | undefined>(
        (found, entry) =>
          found ??
          (entry.id === "guides:start" ? entry : find(entry.entries ?? [])),
        undefined,
      );
    return find(frames.given?.nav.entries ?? []);
  };
  await expect.poll(() => section()?.open).toBe(true);
  await change(() => {
    frames.given?.mb.fold("guides:start", false);
  });
  await expect.poll(() => section()?.open).toBe(false);
});

it.each(["own:side:256", "own:top:56"])(
  "draws ours at the side, and keeps it, when the shell cannot be read for a remembered %s",
  async (remembered) => {
    localStorage.setItem("mb-nav-template", remembered);
    vi.spyOn(api, "GET").mockRejectedValue(new Error("The shell is down."));
    await openAt("/", (client) => {
      client.removeQueries({ queryKey: shellQuery.queryKey });
      // Read for real: each new reader of a failed query asks for it again.
      client.setQueryDefaults(shellQuery.queryKey, {
        enabled: true,
        retry: false,
      });
    });
    const ours = () =>
      document.querySelector(
        "aside[aria-label=Navigation] [data-settings-link]",
      );
    await expect.poll(ours).not.toBeNull();
    const drawn = ours();
    await act(() => new Promise((done) => setTimeout(done, 200)));
    expect(drawn?.isConnected).toBe(true);
    expect(document.querySelector("header.top-nav")).toBeNull();
  },
);
