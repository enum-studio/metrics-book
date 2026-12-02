import { expect, it } from "vitest";
import { metricRecipients } from "./metric-recipients.js";

it.each([
  [["owner"], "owner", ["follower"], ["owner"]],
  [["followers"], "owner", ["follower"], ["follower"]],
  [
    ["owner", "followers"],
    "owner",
    ["owner", "follower"],
    ["owner", "follower"],
  ],
  [["owner", "followers"], null, [], []],
] as const)(
  "selects %s recipients without duplicates",
  (notify, owner, followers, expected) => {
    expect(metricRecipients(owner, followers, notify)).toEqual(expected);
  },
);
