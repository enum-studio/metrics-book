import { queryOptions, useQuery } from "@tanstack/react-query";
import { api, read } from "../../../api/client";
import type { operations } from "../../../api/schema";

type Send =
  operations["get_action_send"]["responses"][200]["content"]["application/json"];
const reasons: Record<NonNullable<Send["reason"]>, string> = {
  grant_expired: "The write was not sent before its permission expired.",
  access_changed: "The access of whoever sent it changed before it was sent.",
  connection_changed: "The connection changed before the write was sent.",
  destination_refused: "The destination refused the write.",
  destination_unavailable: "The destination could not be reached.",
  request_refused:
    "The destination or request did not pass the sending checks.",
  response_too_large: "The destination's reply was too large.",
  sender_failed:
    "The write could not be completed. Check the destination before trying again.",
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
  if (send.error)
    return (
      <p role="alert" className="text-worse">
        {send.error.message}
      </p>
    );
  const status = send.data?.status;
  return (
    <p role="status">
      {status === "done"
        ? "Done"
        : status === "failed"
          ? `Failed: ${send.data?.reason ? reasons[send.data.reason] : "The write could not be completed."}`
          : "Pending"}
    </p>
  );
}
