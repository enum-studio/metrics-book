import { createHmac, hkdfSync, randomUUID, timingSafeEqual } from "node:crypto";

/**
 * The guest of an open demo (docs/decisions/auth.md, "Give a visitor of the demo
 * an id of their own in an app"): an anonymous visitor's own id in the apps that
 * take guests, so that one of them does not see what another made. It is no sign-in.
 * Only the app token route sets it (rest/apps.ts). Beside that route only a press of an
 * action that takes guests, its limits and its status read it (rest/actions.ts), and
 * every other route keeps the one shared anonymous principal.
 */

/** No page of another host can set a name of `__Host-`. */
export const GUEST_COOKIE = "__Host-mb_guest";
/** How long one id lasts. It is not renewed: the next id starts from nothing. */
export const GUEST_SECONDS = 24 * 60 * 60;

const derived = (authSecret: string, purpose: string): Buffer =>
  Buffer.from(
    hkdfSync(
      "sha256",
      Buffer.from(authSecret, "utf8"),
      Buffer.alloc(0),
      purpose,
      32,
    ),
  );
/** The HMAC key of the cookie: HKDF-SHA256 over AUTH_SECRET, a key of its own. */
export const guestKey = (authSecret: string): Buffer =>
  derived(authSecret, "metrics-book guest cookie");
/** The HMAC key of the addresses that guests send from, a key of its own. */
export const guestAddressKey = (authSecret: string): Buffer =>
  derived(authSecret, "metrics-book guest address");
/**
 * What the sends of an address are counted under in the database, which is never told
 * the address. `bucket` is what the demo's own allowances count it by (failureBucket).
 */
export const guestAddress = (key: Buffer, bucket: string): string =>
  createHmac("sha256", key).update(bucket).digest("hex");

/** `<uuid>.<unix seconds>.<mac>`, as it is written and in no other spelling. */
const VALUE =
  /^([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\.([1-9][0-9]{9})\.([\w-]{43})$/u;

const macOf = (key: Buffer, id: string, expires: string) =>
  createHmac("sha256", key).update(`${id}.${expires}`).digest("base64url");

/**
 * The guest a Cookie header names, or undefined: none, two of the name, one that
 * was altered, is over, or is written in any other way than it was set.
 */
export function guestOf(
  key: Buffer,
  header: string | undefined,
  now: number = Date.now(),
): string | undefined {
  const [held, second] = (header ?? "")
    .split(";")
    .map((each) => each.replace(/^[ \t]+|[ \t]+$/gu, ""))
    .filter((each) => each.startsWith(`${GUEST_COOKIE}=`));
  if (held === undefined || second !== undefined) return undefined;
  const [, id, expires, mac] =
    VALUE.exec(held.slice(GUEST_COOKIE.length + 1)) ?? [];
  if (id === undefined || expires === undefined || mac === undefined)
    return undefined;
  // Compared as text: two spellings of base64url can hold the same bytes.
  if (!timingSafeEqual(Buffer.from(mac), Buffer.from(macOf(key, id, expires))))
    return undefined;
  return Number(expires) * 1000 > now ? id : undefined;
}

/** A new guest and the cookie that holds them. Nothing is stored. */
export function newGuest(key: Buffer, now: number = Date.now()) {
  const id = randomUUID();
  const expires = String(Math.floor(now / 1000) + GUEST_SECONDS);
  return {
    id,
    cookie: `${GUEST_COOKIE}=${id}.${expires}.${macOf(key, id, expires)}; Path=/; Max-Age=${String(GUEST_SECONDS)}; HttpOnly; Secure; SameSite=Strict`,
  };
}
