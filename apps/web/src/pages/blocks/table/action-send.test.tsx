import {
  QueryClient,
  QueryClientProvider,
  QueryObserver,
} from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { ActionSendStatus, actionSendQuery } from "./action-send";

it.each([
  ["pending", null, "Pending"],
  ["sending", null, "Pending"],
  ["done", null, "Done"],
  [
    "failed",
    "destination_refused",
    "Failed: The destination refused the write.",
  ],
  [
    "failed",
    "grant_expired",
    "Failed: The write was not sent before its permission expired.",
  ],
  [
    "failed",
    "access_changed",
    "Failed: It was no longer allowed when it was about to be sent.",
  ],
  [
    "unknown",
    "sender_failed",
    "Not known: It may have gone through. Check the service before doing it again.",
  ],
] as const)("shows %s with a reason in words", (status, reason, text) => {
  const client = new QueryClient();
  client.setQueryData(actionSendQuery("send").queryKey, {
    send_id: "send",
    status,
    reason,
    requested_at: "2026-11-25T00:00:00Z",
    advice: null,
    effect: null,
    started_at: null,
    finished_at: null,
  });
  const html = renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <ActionSendStatus sendId="send" />
    </QueryClientProvider>,
  );
  expect(html).toContain(text);
  expect(html).not.toContain("destination_refused");
  client.clear();
});
it("polls only while pending or sending", () => {
  const interval = actionSendQuery("send").refetchInterval;
  if (typeof interval !== "function") throw new Error("missing polling policy");
  for (const status of ["pending", "sending", "done", "failed"] as const) {
    const client = new QueryClient();
    client.setQueryData(actionSendQuery("send").queryKey, {
      status,
      send_id: "send",
      reason: null,
      requested_at: "2026-11-25T00:00:00Z",
      advice: null,
      effect: null,
      started_at: null,
      finished_at: null,
    });
    const query = new QueryObserver(
      client,
      actionSendQuery("send"),
    ).getCurrentQuery();
    expect(interval(query)).toBe(
      status === "pending" || status === "sending" ? 1000 : false,
    );
    client.clear();
  }
});

it.each([false, true])(
  "stops polling after refusal with cached pending status %s",
  (cached) => {
    const client = new QueryClient();
    const options = actionSendQuery("refused");
    if (cached)
      client.setQueryData(options.queryKey, {
        send_id: "refused",
        status: "pending",
        reason: null,
        requested_at: "2026-11-25T00:00:00Z",
        advice: null,
        effect: null,
        started_at: null,
        finished_at: null,
      });
    const query = new QueryObserver(client, options).getCurrentQuery();
    query.setState({ error: new Error("Permission revoked"), status: "error" });
    if (typeof options.refetchInterval !== "function")
      throw new Error("missing polling policy");
    expect(options.refetchInterval(query)).toBe(false);
    client.clear();
  },
);
