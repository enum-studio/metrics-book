import { QueryClient } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vitest";
import { KEPT_KEY, keepAnswers } from "./kept-answers";

afterEach(() => {
  sessionStorage.clear();
  vi.useRealTimers();
});

const signedIn = () => {
  const client = new QueryClient();
  client.setQueryData(["me"], {
    kind: "person",
    id: "person-ada",
    email: "ada@example.com",
    name: "Ada",
    theme: "system",
    may_admin: false,
  });
  return client;
};

it("writes nothing more as the page goes away when nothing changed since the last write", () => {
  vi.useFakeTimers();
  const client = signedIn();
  const stop = keepAnswers(client);
  try {
    client.setQueryData(["values", "net_sales"], { rows: [[1, 2]] });
    vi.advanceTimersByTime(1000);
    const written = vi.spyOn(Storage.prototype, "setItem");
    window.dispatchEvent(new Event("pagehide"));
    expect(written).not.toHaveBeenCalled();
    written.mockRestore();
    expect(sessionStorage.getItem(KEPT_KEY)).toContain("net_sales");
  } finally {
    stop();
  }
});

it("writes a change still waiting as the page goes away", () => {
  vi.useFakeTimers();
  const client = signedIn();
  const stop = keepAnswers(client);
  try {
    client.setQueryData(["values", "net_sales"], { rows: [[1, 2]] });
    vi.advanceTimersByTime(1000);
    client.setQueryData(["values", "orders"], { rows: [[3]] });
    window.dispatchEvent(new Event("pagehide"));
    expect(sessionStorage.getItem(KEPT_KEY)).toContain("orders");
  } finally {
    stop();
  }
});
