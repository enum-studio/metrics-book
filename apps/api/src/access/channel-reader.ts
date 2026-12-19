import type { Principal } from "./principal.js";

/** An alert's `notify` entry that names a Slack channel of stack.yml. */
export const CHANNEL_TARGET = /^channel:([a-z][a-z0-9_]{0,39})$/u;

/** The channel a `notify` entry names, or null for a person, role or owner. */
export function channelOf(target: string): string | null {
  return CHANNEL_TARGET.exec(target)?.[1] ?? null;
}

/**
 * The reader a channel's message is evaluated and decided for. Everyone in the
 * channel reads it and only Slack knows who they are, so it holds `viewer`,
 * the role that reads what is open to all, and no attribute a row rule or a
 * policy could match. It is a kind of its own: a policy that admits people or
 * service accounts by kind admits no channel, and the audit tells them apart.
 */
export function channelReader(
  channel: string,
  requestId: string,
  preview?: { actor: Principal; request_id: string },
): Principal {
  return {
    kind: "channel",
    id: `channel:${channel}`,
    roles: ["viewer"],
    attributes: {},
    via: preview ? "alert_test" : "alert_check",
    ...(preview && { alert_test: preview }),
    client_id: requestId,
  };
}
