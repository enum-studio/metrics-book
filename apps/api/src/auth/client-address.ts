import { isIP } from "node:net";
import { getConnInfo } from "@hono/node-server/conninfo";
import { getIPFromHeader } from "@better-auth/core/utils/ip";
import type { Context } from "hono";
import type { Auth } from "./auth.js";

/** Names the api's own id of a request to Better Auth, for the audit rows it leads to. */
export const REQUEST_ID_HEADER = "x-request-id";

/**
 * The request's headers with the socket's peer appended to X-Forwarded-For.
 * Better Auth walks that header from the right past TRUSTED_PROXIES and never
 * sees the socket, so without this hop a header of one address is believed
 * from anyone who reaches the port. A request with no socket (app.request in
 * process) has no peer, and keeps no forwarded header at all. The request's own
 * id goes with them, never one the client sent.
 */
export function peerHopHeaders(c: Context): Headers {
  const headers = new Headers(c.req.raw.headers);
  const forwarded = headers.get("x-forwarded-for");
  headers.delete("x-forwarded-for");
  const bindings: unknown = c.env;
  const peer =
    typeof bindings === "object" && bindings !== null && "incoming" in bindings
      ? getConnInfo(c).remote.address
      : undefined;
  if (peer !== undefined)
    headers.set(
      "x-forwarded-for",
      forwarded === null ? peer : `${forwarded}, ${peer}`,
    );
  const requestId: unknown = c.get("requestId");
  headers.delete(REQUEST_ID_HEADER);
  if (typeof requestId === "string") headers.set(REQUEST_ID_HEADER, requestId);
  return headers;
}

type IpOptions = {
  ipAddressHeaders?: string[];
  trustedProxies?: string[];
  disableIpTracking?: boolean;
};

/**
 * The client's address, resolved as the rate limiter and the device flow
 * resolve it: from the forwarded header, through TRUSTED_PROXIES. Null where
 * none can be trusted, and never a stand-in: Better Auth's getIP answers
 * 127.0.0.1 in development and test when it finds nothing, which a range that
 * names loopback would take for a client. An IPv6 address is kept whole,
 * where the rate limiter folds it into its /64: a range narrower than that
 * must not match the whole /64.
 */
export function clientAddress(
  c: Context,
  options: Awaited<Auth["$context"]>["options"],
): string | null {
  return addressIn(peerHopHeaders(c), options.advanced.ipAddress);
}

/**
 * The client of a request app.ts made in process for its client (its
 * peerHopHeaders already carry the socket's hop), resolved the same way.
 */
export function requestClientAddress(
  headers: Headers,
  ipAddress: IpOptions | undefined,
): string | null {
  return addressIn(headers, ipAddress);
}

function addressIn(
  headers: Headers,
  ipAddress: IpOptions | undefined,
): string | null {
  if (ipAddress?.disableIpTracking === true) return null;
  for (const name of ipAddress?.ipAddressHeaders ?? ["x-forwarded-for"]) {
    const value = headers.get(name);
    const address =
      value === null
        ? null
        : getIPFromHeader(value, {
            ipv6Subnet: 128,
            trustedProxies: ipAddress?.trustedProxies,
          });
    if (address !== null) return address;
  }
  return null;
}

/** The eight 16-bit groups of an IPv6 address, as numbers. */
function ipv6Groups(address: string): number[] {
  let text = address.split("%")[0] ?? address;
  const dotted = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(text);
  if (dotted !== null) {
    const [a = 0, b = 0, c = 0, d = 0] = dotted.slice(1).map(Number);
    text = `${text.slice(0, dotted.index)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const [head = "", tail] = text.split("::");
  const left = head === "" ? [] : head.split(":");
  const right = tail === undefined || tail === "" ? [] : tail.split(":");
  const fill = tail === undefined ? 0 : 8 - left.length - right.length;
  return [...left, ...Array<string>(fill).fill("0"), ...right].map((group) =>
    Number.parseInt(group, 16),
  );
}

/**
 * What an address is counted under when its failures are counted: an IPv4
 * address as it is, an IPv6 address as its /64 (the smallest network an
 * operator is handed, so one host cannot spread its failures over 2^64
 * addresses), and an address that cannot be resolved as "unresolved". An
 * IPv4-mapped IPv6 address is the IPv4 address it spells.
 */
export function failureBucket(address: string | null): string {
  if (address === null) return "unresolved";
  if (isIP(address) !== 6) return address;
  const groups = ipv6Groups(address);
  if (
    groups.slice(0, 5).every((group) => group === 0) &&
    groups[5] === 0xffff
  ) {
    const [high = 0, low = 0] = groups.slice(6);
    return `${String(high >> 8)}.${String(high & 255)}.${String(low >> 8)}.${String(low & 255)}`;
  }
  const network = groups
    .slice(0, 4)
    .map((group) => group.toString(16).padStart(4, "0"));
  return `${network.join(":")}::/64`;
}
