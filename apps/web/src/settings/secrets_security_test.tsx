import { dehydrate, focusManager, onlineManager } from "@tanstack/react-query";
import { act } from "react";
import { afterEach, expect, it } from "vitest";
import { keepAnswers } from "../api/kept-answers";
import { useDialogs } from "../shell/dialog-test";
import {
  chooseType,
  closeSecrets,
  openSecret,
  SENSITIVE,
  ROWS,
  showSecrets,
} from "./secrets.fixture";
import { secretsSearch } from "../url-state";
import { secretHintsQuery, secretsQuery } from "./secrets-data";

// Security test 7 of docs/specs/2026-12-15-secrets-screen.md: after the page
// closes, no name and no hint is in any storage, in the address or in the
// query cache. All names and hints here are made up.

useDialogs();
afterEach(() => {
  closeSecrets();
  localStorage.clear();
  sessionStorage.clear();
});

const stored = (storage: Storage) =>
  JSON.stringify(Object.fromEntries(Object.entries(storage)));

/** Every place a page could leave a name or a hint behind, as one string. */
async function everywhere(
  client: Awaited<ReturnType<typeof showSecrets>>["client"],
) {
  const databases =
    typeof indexedDB === "undefined" || !("databases" in indexedDB)
      ? []
      : await indexedDB.databases();
  return JSON.stringify({
    local: stored(localStorage),
    session: stored(sessionStorage),
    address: location.href,
    indexed: databases,
    cache: dehydrate(client, { shouldDehydrateQuery: () => true }),
    queries: client
      .getQueryCache()
      .getAll()
      .map(({ queryKey, state }) => ({ queryKey, data: state.data })),
  });
}

it("leaves no name or hint in storage, the address or the query cache once the page closes", async () => {
  const shown = await showSecrets();
  const stop = keepAnswers(shown.client, sessionStorage);
  // The page is open and shows them.
  expect(shown.container.textContent).toContain("k3P9");
  expect(shown.container.textContent).toContain(ROWS[1]?.name);
  // A tab that goes away while the page is open keeps its answers: not these.
  act(() => {
    window.dispatchEvent(new Event("pagehide"));
  });
  // While it is open the answers are in memory, and nowhere else.
  const open = JSON.stringify({
    local: stored(localStorage),
    session: stored(sessionStorage),
    address: location.href,
  });
  for (const each of SENSITIVE) expect(open).not.toContain(each);

  await shown.unmount();
  const closed = await everywhere(shown.client);
  for (const each of SENSITIVE) expect(closed).not.toContain(each);
  expect(shown.client.getQueryCache().find({ queryKey: ["secrets"] })).toBe(
    undefined,
  );
  expect(shown.container.textContent).toBe("");
  act(() => {
    window.dispatchEvent(new Event("pagehide"));
  });
  const after = await everywhere(shown.client);
  for (const each of SENSITIVE) expect(after).not.toContain(each);
  stop();
});

it("keeps the search text in the page, not in storage or the address", async () => {
  const shown = await showSecrets();
  const field = shown.container.querySelector<HTMLInputElement>(
    "input[aria-label='Find a secret']",
  );
  if (!field) throw new Error("Missing the search field");
  act(() => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )?.set?.call(field, "shopify-ish-search");
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  window.dispatchEvent(new Event("pagehide"));
  const place = await everywhere(shown.client);
  expect(place).not.toContain("shopify-ish-search");
});

it("puts the type in the address, and never a name, with a secret open", async () => {
  const shown = await showSecrets();
  const stop = keepAnswers(shown.client, sessionStorage);
  await chooseType("pipelines");
  const panel = openSecret("SOURCES__SHOP__ACCESS_TOKEN");
  expect(panel.textContent).toContain("k3P9");
  act(() => {
    window.dispatchEvent(new Event("pagehide"));
  });
  expect(location.pathname + location.search).toBe(
    "/settings/secrets?type=pipelines",
  );
  const open = JSON.stringify({
    local: stored(localStorage),
    session: stored(sessionStorage),
    history: history.state as unknown,
  });
  for (const each of SENSITIVE) expect(open).not.toContain(each);
  await shown.unmount();
  const closed = await everywhere(shown.client);
  for (const each of SENSITIVE) expect(closed).not.toContain(each);
  stop();
});

it("takes the last four out of an open panel, and the panel away, with the right to see them", async () => {
  const { answers, client } = await showSecrets();
  const panel = openSecret("SOURCES__SHOP__ACCESS_TOKEN");
  expect(panel.textContent).toContain("k3P9");
  const again = () =>
    act(async () => {
      await client.invalidateQueries({ queryKey: ["secrets"] });
      await new Promise((resolve) => setTimeout(resolve, 5));
    });
  const refusal = { status: 403, body: { error: "forbidden", message: "No." } };
  answers.hints = refusal;
  await again();
  expect(panel.isConnected).toBe(true);
  expect(document.body.textContent).not.toContain("k3P9");
  answers.list = refusal;
  await again();
  expect(document.querySelector("dialog")).toBeNull();
  for (const each of SENSITIVE)
    expect(document.body.textContent).not.toContain(each);
});

it("takes only a known type from the address", () => {
  const read = (search: object) => secretsSearch(search as never);
  expect(read({ type: "pipelines" })).toEqual({ type: "pipelines" });
  for (const type of ["SOURCES__SHOP__ACCESS_TOKEN", "toString", 1, null])
    expect(read({ type })).toEqual({});
});

it("does not read the answers again on focus, on reconnect or on a timer", async () => {
  const shown = await showSecrets();
  const before = shown.asked.length;
  const settle = () => new Promise((resolve) => setTimeout(resolve, 50));
  try {
    // The query library's own switches: it ignores a made-up window event.
    await act(async () => {
      focusManager.setFocused(false);
      focusManager.setFocused(true);
      await settle();
    });
    expect(shown.asked).toHaveLength(before);
    await act(async () => {
      onlineManager.setOnline(false);
      onlineManager.setOnline(true);
      await settle();
    });
    expect(shown.asked).toHaveLength(before);
  } finally {
    focusManager.setFocused(undefined);
    onlineManager.setOnline(true);
  }
  for (const query of [secretsQuery, secretHintsQuery])
    expect(query.refetchInterval).toBe(false);
});
