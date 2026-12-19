import type { Undelivered } from "./data";

/** "Slack: not delivered", or not confirmed, with the api's reason in words. */
export function NotDelivered({
  messages,
}: {
  messages: readonly Undelivered[];
}) {
  return messages.map(({ channel, message, uncertain }) => (
    <p key={channel} data-undelivered={channel} className="text-meta">
      <span className="font-medium">
        {channel === "slack" ? "Slack" : "Email"}: not{" "}
        {uncertain ? "confirmed" : "delivered"}.
      </span>{" "}
      {message}
    </p>
  ));
}
