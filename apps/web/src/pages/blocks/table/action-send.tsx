import { queryOptions, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { api, read } from "../../../api/client";
import type { operations } from "../../../api/schema";

type Send =
  operations["get_action_send"]["responses"][200]["content"]["application/json"];
const reasons: Record<NonNullable<Send["reason"]>, string> = {
  grant_expired: "The write was not sent before its permission expired.",
  access_changed: "It was no longer allowed when it was about to be sent.",
  connection_changed: "The connection changed before the write was sent.",
  destination_refused: "The destination refused the write.",
  destination_unavailable: "The destination could not be reached.",
  request_refused:
    "The destination or request did not pass the sending checks.",
  response_too_large: "The destination's reply was too large.",
  answer_refused:
    "It was done, but the destination's answer could not be read.",
  token_refused: "The destination refused the sign-in.",
  token_changes: "The destination's sign-in answered with something else.",
  handler_failed:
    "The action's own code stopped before it made a call that writes.",
  sender_failed:
    "It may have gone through. Check the service before doing it again.",
};
export const actionSendQuery = (id: string) =>
  queryOptions({
    queryKey: ["pages", "action_sends", id],
    queryFn: () =>
      read(api.GET("/api/v1/actions/sends/{id}", { params: { path: { id } } })),
    retry: false,
    refetchInterval: (query) =>
      query.state.error === null &&
      (query.state.data === undefined ||
        ["pending", "sending"].includes(query.state.data.status))
        ? 1000
        : false,
  });
export function ActionSendStatus({ sendId }: { sendId: string }) {
  const send = useQuery(actionSendQuery(sendId));
  const client = useQueryClient();
  const ended =
    send.data !== undefined &&
    !["pending", "sending"].includes(send.data.status);
  // What an app says live may have changed with the send (D17).
  useEffect(() => {
    if (ended) void client.invalidateQueries({ queryKey: ["live"] });
  }, [ended, client]);
  if (send.error)
    return (
      <p role="alert" className="text-worse">
        {send.error.message}
      </p>
    );
  const status = send.data?.status;
  const why = send.data?.reason ? reasons[send.data.reason] : undefined;
  return (
    <p role="status">
      {status === "done"
        ? "Done"
        : status === "failed"
          ? `Failed: ${why ?? "The write could not be completed."}`
          : status === "unknown"
            ? `Not known: ${why ?? reasons.sender_failed}`
            : "Pending"}
    </p>
  );
}
