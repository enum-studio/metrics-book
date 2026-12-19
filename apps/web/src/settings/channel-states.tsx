import type { ChannelState } from "./notification-data";

const WORDS: Record<ChannelState["state"], string> = {
  sent: "sent",
  waiting: "not sent yet",
  limited: "held back by the message limit",
  not_sent: "not delivered",
  not_confirmed: "not confirmed",
};

const DAY = new Intl.DateTimeFormat("en-GB", {
  day: "numeric",
  month: "short",
  year: "numeric",
});

/** Each Slack channel of an alert with what became of its newest message. */
export function ChannelStates({
  channels,
}: {
  channels: readonly ChannelState[];
}) {
  return channels.map(({ channel, state, message, at }) => (
    <p key={channel} data-channel-state={state} className="text-meta">
      <span className="font-medium">
        Slack channel {channel}: {WORDS[state]}
        {at !== null && `, ${DAY.format(new Date(at))}`}.
      </span>
      {message !== null && ` ${message}`}
    </p>
  ));
}

/**
 * The same on the alert's row, only for channels that may have got nothing, also
 * when the alert's own limit held it back.
 * Undefined without one, so the row leaves no empty line.
 */
export function channelTrouble(channels: readonly ChannelState[] = []) {
  const lost = channels.filter(
    ({ state }) => state !== "sent" && state !== "waiting",
  );
  if (lost.length === 0) return undefined;
  return lost.map(({ channel, state }) => (
    <span
      key={channel}
      data-channel-trouble={channel}
      className="block text-ink"
    >
      Slack channel {channel}: {WORDS[state]}
    </span>
  ));
}
