import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterContextProvider,
} from "@tanstack/react-router";
import { act, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it } from "vitest";
import { PolicyTags } from "./policy-tags";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
afterEach(() => {
  document.body.replaceChildren();
});

/** The chips link to their tag's page, so they are drawn inside a router. */
const router = createRouter({
  routeTree: createRootRoute(),
  history: createMemoryHistory(),
});

function show(element: ReactElement) {
  act(() => {
    createRoot(document.body.appendChild(document.createElement("div"))).render(
      <RouterContextProvider router={router}>{element}</RouterContextProvider>,
    );
  });
  return document.body;
}

function chips(body: HTMLElement) {
  return [...body.querySelectorAll<HTMLAnchorElement>("[data-policy-tag]")];
}

function note(chip: HTMLElement) {
  const id = chip.getAttribute("aria-describedby");
  return id ? document.getElementById(id) : null;
}

it("shows one chip per tag, described by its description without hover", () => {
  const body = show(
    <PolicyTags
      tags={[
        { name: "pii", description: "Identifies a person.", masked: false },
        { name: "salary", description: null, masked: false },
      ]}
    />,
  );

  const found = chips(body);
  expect(found.map((chip) => chip.textContent)).toEqual(["pii", "salary"]);
  expect(found.map((chip) => note(chip)?.textContent)).toEqual([
    "Identifies a person.",
    "Policy tag salary",
  ]);
  expect(found.every((chip) => chip.getAttribute("title") === null)).toBe(true);
});

it("opens the tag's own page from its chip", () => {
  const body = show(
    <PolicyTags
      tags={[
        { name: "pii", description: "Identifies a person.", masked: false },
      ]}
    />,
  );
  const [chip] = chips(body);
  expect(chip?.tagName).toBe("A");
  expect(chip?.getAttribute("href")).toBe("/catalog/policy-tags/pii");
  expect(chip?.tabIndex).toBe(0);
});

it("keeps a hidden copy of a chip a link, out of the tab order", () => {
  const body = show(
    <PolicyTags
      tags={[{ name: "pii", description: null, masked: false }]}
      focusable={false}
    />,
  );
  const [chip] = chips(body);
  expect(chip?.getAttribute("href")).toBe("/catalog/policy-tags/pii");
  expect(chip?.tabIndex).toBe(-1);
});

it("wraps the longest tag name instead of widening its row", () => {
  const longest = "a".repeat(63);
  const body = show(
    <PolicyTags
      tags={[{ name: longest, description: null, masked: false }]}
      className="ms-2"
    />,
  );

  const [chip] = chips(body);
  expect(chip?.className).toContain("[overflow-wrap:anywhere]");
  expect(chip?.className).toContain("max-w-full");
  expect(body.querySelector("[aria-label='Policy tags']")?.className).toContain(
    "ms-2",
  );
});

it("says beside the chips when tags fell back and which masks are denied", () => {
  const body = show(
    <PolicyTags
      tags={[
        { name: "pii", description: null, masked: false },
        { name: "pay", description: null, masked: false },
      ]}
      fallback
      unfit={["pay"]}
    />,
  );

  const notes = [...body.querySelectorAll("[data-policy-tags-note]")];
  expect(notes.map((each) => each.textContent)).toEqual([
    "Every tag of its mart: its references could not be resolved",
    "pay: mask does not fit this column; denied",
  ]);
  expect(
    chips(body).map((chip) => chip.getAttribute("data-policy-tag-unfit")),
  ).toEqual([null, "true"]);
});

it("says nothing beside chips whose lineage and masks are fine", () => {
  const body = show(
    <PolicyTags
      tags={[{ name: "pii", description: null, masked: false }]}
      unfit={[]}
    />,
  );

  expect(body.querySelector("[data-policy-tags-note]")).toBeNull();
});

it("shows nothing for a field without tags", () => {
  const body = show(<PolicyTags tags={[]} />);

  expect(body.querySelector("[aria-label='Policy tags']")).toBeNull();
});

it("says what a masked tag gives the caller, in the mask's own word", () => {
  const masks = [
    ["sha256", "hashed for you"],
    ["sha256_number", "hashed for you"],
    ["deny", "hidden for you"],
    ["null", "hidden for you"],
    ["constant", "hidden for you"],
    ["round", "rounded for you"],
    ["last4", "last 4 for you"],
    ["year", "year only for you"],
  ] as const;
  const body = show(
    <PolicyTags
      tags={masks.map(([mask]) => ({
        name: `t_${mask}`,
        description: null,
        masked: true,
        mask,
      }))}
    />,
  );

  expect(
    chips(body).map(
      (chip) =>
        chip.querySelector("[data-policy-tag-mask]")?.textContent ?? null,
    ),
  ).toEqual(masks.map(([, phrase]) => phrase));
});

it("shows only the tag name when the caller may see the real values", () => {
  const body = show(
    <PolicyTags
      tags={[
        { name: "pii", description: "Identifies a person.", masked: false },
      ]}
    />,
  );

  const [chip] = chips(body);
  if (!chip) throw new Error("no chip");
  expect(chip.textContent).toBe("pii");
  expect(body.querySelector("[data-policy-tag-mask]")).toBeNull();
  expect(note(chip)?.textContent).toBe("Identifies a person.");
});

it("locks a column the lineage check flags, with the command that fixes it, even without a declared tag", () => {
  const body = show(
    <PolicyTags
      lineage={[
        {
          tag: "pii",
          code: "policy_tags.lineage_untagged",
          origin: "shop.customers.email",
          suggestion: "mb tags apply pii shop.customers.email --downstream",
        },
      ]}
    />,
  );

  expect(chips(body)).toEqual([]);
  const lock = body.querySelector('[data-policy-tag-lock="pii"]');
  expect(lock?.getAttribute("role")).toBe("note");
  expect(lock?.querySelector("svg")?.getAttribute("aria-hidden")).toBe("true");
  expect(lock?.textContent).toContain("Locked for everyone");
  expect(lock?.textContent).toContain("shop.customers.email");
  expect(lock?.querySelector("code")?.textContent).toBe(
    "mb tags apply pii shop.customers.email --downstream",
  );
});

const LOCK = {
  tag: "pii",
  code: "policy_tags.lineage_untagged",
  origin: "shop.customers.email",
  suggestion: "mb tags apply pii shop.customers.email --downstream",
};

it("writes the lock in the body font and keeps the fix behind a disclosure", () => {
  const body = show(<PolicyTags lineage={[LOCK]} />);
  const lock = body.querySelector('[data-policy-tag-lock="pii"]');
  expect(lock?.className).toContain("font-sans");
  const details = lock?.querySelector("details");
  expect(details?.open).toBe(false);
  expect(details?.querySelector("summary")?.textContent).toBe("How to fix");
  expect(details?.querySelector("code")?.textContent).toBe(LOCK.suggestion);
  // Only the command is code: the sentence is outside it.
  expect(lock?.querySelectorAll("code")).toHaveLength(1);
});

it("says a lock comes from a column the reader can't see, with the fix in words", () => {
  const hidden = {
    ...LOCK,
    origin: null,
    suggestion: "The project's own check names it.",
  };
  const body = show(<PolicyTags lineage={[hidden]} />);
  const lock = body.querySelector('[data-policy-tag-lock="pii"]');
  expect(lock?.textContent).toContain("derived from a column you can't see");
  expect(lock?.textContent).toContain(hidden.suggestion);
  expect(lock?.textContent).not.toContain("null");
  // No command to run, so nothing is shown as one.
  expect(lock?.textContent).not.toContain("Run:");
  expect(lock?.querySelector("code")).toBeNull();
});

it("shows the lock instead of its tag's masked chip", () => {
  const body = show(
    <PolicyTags
      tags={[
        { name: "pii", description: null, masked: true, mask: "sha256" },
        { name: "salary", description: null, masked: true, mask: "round" },
      ]}
      lineage={[LOCK]}
    />,
  );
  expect(chips(body).map((chip) => chip.dataset.policyTag)).toEqual(["salary"]);
  // The column is denied to everyone, so no chip says what the reader gets.
  expect(body.querySelector("[data-policy-tag-mask]")).toBeNull();
  expect(body.querySelector('[data-policy-tag-lock="pii"]')).not.toBeNull();
});

it("shows a compact lock as one chip described by the whole sentence", () => {
  const body = show(<PolicyTags lineage={[LOCK]} compact />);
  const lock = body.querySelector<HTMLElement>('[data-policy-tag-lock="pii"]');
  expect(lock?.textContent).toBe("Locked: pii");
  expect(lock?.title).toContain("derived from shop.customers.email");
  const id = lock?.getAttribute("aria-describedby");
  expect(id && document.getElementById(id)?.textContent).toContain(
    "Locked for everyone",
  );
  expect(body.querySelector("details")).toBeNull();
});
