import type { MiddlewareHandler } from "hono";
import { cookiePrefixFor } from "../auth/auth.js";
import { DEVICE_COOKIE } from "../auth/password.js";

/** A cookie's name as RFC 6265 allows it: a token of plain ASCII. */
const NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/u;
/** What this api's own cookies hold: RFC 6265's cookie-octets. */
const VALUE = /^[!#-+\--:<-[\]-~]*$/u;

/**
 * A Cookie header with the pairs every parser reads alike, and no other.
 *
 * Two parsers read it here: Hono's trims space and tab from a name, Better
 * Auth's also U+00A0 and all else JavaScript calls space. A browser refuses
 * a sibling host's `__Host-better-auth.session_token`, but takes one with
 * U+00A0 before the name, which Better Auth would then read as ours.
 *
 * Nothing in the header says which of two cookies of one name is ours, and no
 * browser sends two of `__Host-`. So with one of our names twice, or holding
 * what we never write, every cookie of ours goes and the request is signed
 * out. A broken percent escape is such a value: of `a%41%` Hono's parser reads
 * `aA%`, and Better Auth's `a%41%`. One pair of quotes around a value of ours is taken off first, since the
 * two parsers do that by different rules. The known device's cookie alone may
 * be there more than once: password.ts reads every value and trusts only what
 * the api signed.
 */
export function plainCookies(header: string, prefix: string): string {
  const own = new Set<string>();
  let unsure = false;
  const pairs = header.split(";").flatMap((sent) => {
    const pair = trimmed(sent);
    const equals = pair.indexOf("=");
    const name = trimmed(pair.slice(0, Math.max(equals, 0)));
    if (!NAME.test(name)) return [];
    const ours =
      name.startsWith(`${prefix}.`) && name !== `${prefix}.${DEVICE_COOKIE}`;
    const written = trimmed(pair.slice(equals + 1));
    const value = ours ? unquoted(written) : written;
    if (ours) {
      unsure ||= own.has(name) || !VALUE.test(value) || !decodes(value);
      own.add(name);
    }
    return [{ ours, pair: `${name}=${value}` }];
  });
  return pairs
    .filter(({ ours }) => !(ours && unsure))
    .map(({ pair }) => pair)
    .join("; ");
}

/** Whether its percent escapes read as UTF-8, as each value we write does. */
function decodes(value: string): boolean {
  try {
    decodeURIComponent(value);
    return true;
  } catch {
    return false;
  }
}

/** Without the one pair of double quotes RFC 6265 lets a value stand in. */
function unquoted(value: string): string {
  return value.length > 1 && value.startsWith('"') && value.endsWith('"')
    ? value.slice(1, -1)
    : value;
}

/** Without the space and tab around it: all that RFC 6265 lets a server remove. */
function trimmed(text: string): string {
  const blank = (at: number) => text[at] === " " || text[at] === "\t";
  let start = 0;
  let end = text.length;
  while (start < end && blank(start)) start += 1;
  while (end > start && blank(end - 1)) end -= 1;
  return text.slice(start, end);
}

/**
 * Rewrites the request's own Cookie header, before anything reads a cookie, so
 * Better Auth, which is handed the request itself, gets this one too.
 */
export function plainCookieHeader(baseUrl: URL): MiddlewareHandler {
  const prefix = cookiePrefixFor(baseUrl);
  return (c, next) => {
    const { headers } = c.req.raw;
    const sent = headers.get("cookie");
    if (sent !== null) {
      const plain = plainCookies(sent, prefix);
      if (plain === "") headers.delete("cookie");
      else if (plain !== sent) headers.set("cookie", plain);
    }
    return next();
  };
}
