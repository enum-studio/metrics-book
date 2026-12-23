/**
 * What leaves the browser for an app, and what it will take back (D17).
 */
import { afterEach, expect, it, vi } from "vitest";
import { askPart, LIVE_BYTES, LIVE_MS } from "./live-ask";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const ask = (signal = new AbortController().signal) =>
  askPart({
    url: "https://purchasing.example.com/metrics-book/provides/on_order",
    origin: "https://purchasing.example.com",
    token: "part-token",
    contract: "trial-1",
    keys: ["A-1"],
    signal,
  });

it("sends the token and the keys, no cookie, and follows no redirect", async () => {
  const sent = vi.fn<typeof fetch>(() =>
    Promise.resolve(Response.json({ rows: {} })),
  );
  vi.stubGlobal("fetch", sent);
  await expect(ask()).resolves.toEqual({ rows: {} });
  expect(sent).toHaveBeenCalledTimes(1);
  const [url, request] = sent.mock.calls[0] ?? [];
  expect(url).toBe(
    "https://purchasing.example.com/metrics-book/provides/on_order",
  );
  expect(request).toMatchObject({
    method: "POST",
    mode: "cors",
    credentials: "omit",
    redirect: "error",
    referrerPolicy: "no-referrer",
    cache: "no-store",
    headers: {
      authorization: "Bearer part-token",
      "content-type": "application/json",
    },
    body: JSON.stringify({ contract: "trial-1", keys: ["A-1"] }),
  });
});

it.each([
  ["a status that is not 200", () => new Response("{}", { status: 201 })],
  ["a body that is not JSON", () => new Response("<p>no</p>")],
  ["a body over the limit", () => new Response("1".repeat(LIVE_BYTES + 1))],
])("refuses %s", async (_name, answer) => {
  vi.stubGlobal("fetch", () => Promise.resolve(answer()));
  await expect(ask()).rejects.toThrow();
});

it("gives up on an app that does not answer in ten seconds", async () => {
  vi.useFakeTimers();
  vi.stubGlobal(
    "fetch",
    (_url: string, { signal }: { signal: AbortSignal }) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => {
          reject(new Error("aborted"));
        });
      }),
  );
  const refused = expect(ask()).rejects.toThrow("aborted");
  await vi.advanceTimersByTimeAsync(LIVE_MS);
  await refused;
});

it.each([
  ["an address off the app's origin", { url: "https://other.example.com/x" }],
  ["our own origin", { url: `${window.origin}/x`, origin: window.origin }],
  ["more than 200 keys", { keys: Array.from({ length: 201 }, String) }],
])("sends nothing to %s", async (_name, over) => {
  const sent = vi.fn<typeof fetch>();
  vi.stubGlobal("fetch", sent);
  await expect(
    askPart({
      url: "https://purchasing.example.com/metrics-book/provides/on_order",
      origin: "https://purchasing.example.com",
      token: "part-token",
      contract: "trial-1",
      keys: ["A-1"],
      signal: new AbortController().signal,
      ...over,
    }),
  ).rejects.toThrow();
  expect(sent).not.toHaveBeenCalled();
});
