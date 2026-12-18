import type { Undelivered } from "./data";

/** "Slack: not delivered", with the reason the api gives in words. */
export function NotDelivered({
  messages,
}: {
  messages: readonly Undelivered[];
}) {
  return messages.map(({ channel, message }) => (
    <p key={channel} data-undelivered={channel} className="text-meta">
      <span className="font-medium">
        {channel === "slack" ? "Slack" : "Email"}: not delivered.
      </span>{" "}
      {message}
    </p>
  ));
}
