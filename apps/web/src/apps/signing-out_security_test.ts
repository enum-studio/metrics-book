import { QueryClient } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vitest";
import { meQuery } from "../api/account";
import { api, ApiError } from "../api/client";
import { onSessionEnd } from "../api/session-ended";
import { signOutEverywhere } from "../settings/connections";
import { onSigningOut, tellSigningOut } from "./signing-out";

const stop: (() => void)[] = [];
afterEach(() => {
  for (const each of stop.splice(0)) each();
  vi.restoreAllMocks();
});
const listening = () => {
  const heard = vi.fn();
  stop.push(
    onSigningOut(() => {
      heard();
    }),
  );
  return heard;
};

it("tells every page that listens, and none that has stopped", async () => {
  const [one, other, gone] = [listening(), listening(), listening()];
  stop.pop()?.();
  tellSigningOut();
  await vi.waitFor(() => {
    expect(one).toHaveBeenCalledTimes(1);
    expect(other).toHaveBeenCalledTimes(1);
  });
  expect(gone).not.toHaveBeenCalled();
});

it("tells them before the session ends, and not after", async () => {
  const order: string[] = [];
  const post = vi.spyOn(BroadcastChannel.prototype, "postMessage");
  post.mockImplementation(() => {
    order.push("told");
  });
  vi.spyOn(api, "POST").mockImplementation(() => {
    order.push("signed out");
    return Promise.resolve({ data: {}, response: new Response() });
  });
  await signOutEverywhere();
  expect(order).toEqual(["told", "signed out"]);
});

it("tells them once when the api says that the session has ended", async () => {
  const heard = listening();
  const client = new QueryClient();
  client.setQueryData(meQuery.queryKey, {
    kind: "person",
    id: "a",
    name: "Alex",
    email: "alex@example.com",
    may_admin: false,
    access_version: "v1",
    theme: "light",
  });
  const handle = onSessionEnd(client, () => undefined);
  handle(new ApiError(403, "forbidden", "No."));
  handle(new ApiError(401, "unauthorized", "Sign in again."));
  handle(new ApiError(401, "unauthorized", "Again."));
  await vi.waitFor(() => {
    expect(heard).toHaveBeenCalledTimes(1);
  });
});
