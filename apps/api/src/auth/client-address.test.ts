import { describe, expect, it } from "vitest";
import { failureBucket } from "./client-address.js";

describe("failureBucket", () => {
  it("keeps an IPv4 address as it is, and gives an unresolved one its own name", () => {
    expect(failureBucket("192.0.2.7")).toBe("192.0.2.7");
    expect(failureBucket(null)).toBe("unresolved");
  });

  it.each([
    ["2001:db8::1", "2001:0db8:0000:0000::/64"],
    ["2001:DB8:0:0:ffff:ffff:ffff:ffff", "2001:0db8:0000:0000::/64"],
    ["2001:db8:1:2:3:4:5:6", "2001:0db8:0001:0002::/64"],
    ["2001:db8:1:2::", "2001:0db8:0001:0002::/64"],
    ["::1", "0000:0000:0000:0000::/64"],
    ["fe80::1%eth0", "fe80:0000:0000:0000::/64"],
  ])("folds the IPv6 address %s into its /64", (address, bucket) => {
    expect(failureBucket(address)).toBe(bucket);
  });

  it("reads an IPv4-mapped IPv6 address as the IPv4 address it spells", () => {
    expect(failureBucket("::ffff:192.0.2.7")).toBe("192.0.2.7");
    expect(failureBucket("::ffff:c000:207")).toBe("192.0.2.7");
  });

  it("puts two hosts of one /64 in one bucket and a neighbouring /64 in another", () => {
    expect(failureBucket("2001:db8:0:1::5")).toBe(
      failureBucket("2001:db8:0:1:aaaa:bbbb:cccc:dddd"),
    );
    expect(failureBucket("2001:db8:0:1::5")).not.toBe(
      failureBucket("2001:db8:0:2::5"),
    );
  });
});
