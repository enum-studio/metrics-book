import type { Undelivered } from "./data";

/**
 * "Slack: not delivered", or not confirmed, with the api's reason in words. A
 * message the alert's own limit held back is "not sent": nothing failed.
 */
export function NotDelivered({
  messages,
}: {
  messages: readonly Undelivered[];
}) {
  return messages.map(({ channel, reason, message, uncertain }) => (
    <p key={channel} data-undelivered={channel} className="text-meta">
      <span className="font-medium">
        {channel === "slack" ? "Slack" : "Email"}: not{" "}
        {reason === "message_limit"
          ? "sent"
          : uncertain
            ? "confirmed"
            : "delivered"}
        .
      </span>{" "}
      {message}
    </p>
  ));
}
