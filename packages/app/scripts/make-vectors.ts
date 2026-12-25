import {
  generateKeyPairSync,
  sign,
  createHmac,
  type KeyObject,
} from "node:crypto";
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { format } from "prettier";

// Writes vectors.json with two keys made here and thrown away: no private key
// is in the file, in the repository or anywhere else. Every run makes other
// keys, so run it only to add a case: pnpm --dir packages/app gen:vectors
const TRUSTED = "mb-test-1";
const stack = "https://metrics.example.com";
const origin = "https://purchasing.example.com";
const contract = "trial-1";
const seconds = (date: string) => Date.parse(date) / 1000;

const pair = () => generateKeyPairSync("ed25519");
const trusted = pair();
const stranger = pair();
const jwk = trusted.publicKey.export({ format: "jwk" });

const encoded = (value: unknown) =>
  Buffer.from(JSON.stringify(value)).toString("base64url");
const header = { alg: "EdDSA", typ: "mb-app+jwt", kid: TRUSTED };
// A real token lives a minute. These live until 2100, so the file needs no clock.
const claims = {
  iss: stack,
  aud: origin,
  contract,
  use: "app",
  sub: "person-1",
  email: "buyer@example.com",
  name: "Example Buyer",
  permissions: ["see_orders", "edit_orders"],
  attributes: { markets: ["DK", "SE"] },
  visit: "0b7c5f0e-7f43-4f0e-9d0e-6a4c3f1d2b10",
  iat: seconds("2026-01-01T00:00:00Z"),
  exp: seconds("2100-01-01T00:00:00Z"),
  jti: "5d0a5b0e-2f0b-4a39-8a55-0e0f8f3c7a21",
};
type Change = {
  header?: Record<string, unknown>;
  claims?: Record<string, unknown>;
  key?: KeyObject;
  signature?: (signed: string) => string;
};
const parts = (change: Change = {}) => {
  const signed = [
    encoded({ ...header, ...change.header }),
    encoded({ ...claims, ...change.claims }),
  ];
  const text = signed.join(".");
  return [
    ...signed,
    change.signature?.(text) ??
      sign(null, Buffer.from(text), change.key ?? trusted.privateKey).toString(
        "base64url",
      ),
  ];
};
const refused = (name: string, change: Change) => ({
  name,
  valid: false,
  parts: parts(change),
});
const signedForOther = parts({ claims: { sub: "person-2" } })[2] ?? "";

/** One to accept, and the person a check then reads from it. */
const accepted = (name: string, changed: Partial<typeof claims> = {}) => {
  const { sub, email, permissions, attributes, visit, ...rest } = {
    ...claims,
    ...changed,
  };
  return {
    name,
    valid: true,
    person: { id: sub, email, name: rest.name, permissions, attributes, visit },
    parts: parts({ claims: changed }),
  };
};

const vectors = [
  accepted("valid"),
  accepted("valid, holding nothing", {
    permissions: [],
    attributes: { markets: [] },
  }),
  refused("expired", {
    claims: {
      iat: seconds("2026-01-01T00:00:00Z"),
      exp: seconds("2026-01-01T00:01:00Z"),
    },
  }),
  refused("made for another app", {
    claims: { aud: "https://other.example.com" },
  }),
  refused("made for two apps", {
    claims: { aud: [origin, "https://other.example.com"] },
  }),
  refused("from another issuer", {
    claims: { iss: "https://metrics.example.org" },
  }),
  refused("from the issuer of our access tokens", {
    claims: { iss: `${stack}/api/auth` },
  }),
  refused("an access token's type", { header: { typ: "at+jwt" } }),
  refused("no type", { header: { typ: undefined } }),
  refused("signed with another key", { key: stranger.privateKey }),
  refused("names a key nobody serves", {
    header: { kid: "mb-test-2" },
    key: stranger.privateKey,
  }),
  refused("names no key", { header: { kid: undefined } }),
  refused("alg none", { header: { alg: "none" }, signature: () => "" }),
  refused("the public key used as a shared one", {
    header: { alg: "HS256" },
    signature: (text) =>
      createHmac("sha256", Buffer.from(String(jwk.x), "base64url"))
        .update(text)
        .digest("base64url"),
  }),
  refused("claims changed after signing", { signature: () => signedForOther }),
  refused("made for something else than an app", { claims: { use: "part" } }),
  refused("another contract", { claims: { contract: "trial-0" } }),
  ...Object.keys(claims).map((name) =>
    refused(`missing claim ${name}`, { claims: { [name]: undefined } }),
  ),
  refused("permissions as one text", {
    claims: { permissions: "see_orders edit_orders" },
  }),
  refused("a permission that is no text", {
    claims: { permissions: ["see_orders", 7] },
  }),
  refused("an expiry written as text", {
    claims: { exp: String(claims.exp) },
  }),
  refused("an email address that is no text", { claims: { email: 7 } }),
];

// The same tokens as the cookie of an app with a session of its own. There the
// age counts, so each says what the clock of the check has to say.
const made = claims.iat;
const minute = { exp: made + 60 };
type Sent = {
  /** Seconds since the token was made. */
  age?: number;
  method?: string;
  origin?: string | null;
  claims?: Record<string, unknown>;
  /** The person of a token in the Authorization header beside the cookie. */
  beside?: string;
  /** The cookie's name as it arrives, where it is not the one the app sets. */
  named?: string;
  /** Another cookie after it, by its name, of another person. */
  second?: string;
};
const NAME = "__Host-mb_app";
const cookie = (
  name: string,
  valid: boolean,
  {
    age = 0,
    method = "GET",
    origin: from = null,
    claims: more,
    beside,
    named = NAME,
    second,
  }: Sent,
) => ({
  name,
  valid,
  now: made + age,
  method,
  origin: from,
  sent: [
    { name: named, parts: parts({ claims: { ...minute, ...more } }) },
    ...(second === undefined
      ? []
      : [
          {
            name: second,
            parts: parts({ claims: { ...minute, sub: "person-2" } }),
          },
        ]),
  ],
  ...(beside !== undefined && {
    authorization: parts({ claims: { ...minute, sub: beside } }),
  }),
});
const cookies = [
  cookie("a read, just made", true, {}),
  cookie("a read, 89 seconds old", true, { age: 89 }),
  cookie("a read, 90 seconds old", false, { age: 90 }),
  cookie("90 seconds old, and says it lives until 2100", false, {
    age: 90,
    claims: { exp: claims.exp },
  }),
  cookie("made 31 seconds from now", false, { age: -31 }),
  cookie("a change from the app's own page", true, { method: "POST", origin }),
  cookie("a change that names no Origin", false, { method: "POST" }),
  cookie("a change from a sibling host", false, {
    method: "POST",
    origin: "https://other.example.com",
  }),
  cookie("a change from Metrics Book's own page", false, {
    method: "DELETE",
    origin: stack,
  }),
  cookie("a change from an opaque origin", false, {
    method: "PUT",
    origin: "null",
  }),
  cookie("a read by a page of a sibling host", false, {
    origin: "https://other.example.com",
  }),
  cookie("the token of a part", false, { claims: { use: "part:on_order" } }),
  cookie("made for another app", false, {
    claims: { aud: "https://other.example.com" },
  }),
  cookie("from another issuer", false, {
    claims: { iss: "https://metrics.example.org" },
  }),
  cookie("beside a token of the same person", true, {
    method: "POST",
    beside: claims.sub,
  }),
  cookie("beside a token of another person", false, { beside: "person-2" }),
  cookie("two cookies of the name", false, { second: NAME }),
  // A sibling host can set these names, since they do not begin with __Host-. A check
  // that strips more than spaces and tabs around a name takes them for the app's own.
  ...Object.entries({ "U+00A0": "\u00a0", "U+FEFF": "\ufeff" }).flatMap(
    ([code, before]) => [
      cookie(`${code} before the name`, false, { named: before + NAME }),
      cookie(`${code} before the name of a second one`, true, {
        second: before + NAME,
      }),
    ],
  ),
];

const file = {
  about:
    "Tokens to run a check against, in any language. Test data: the keys were made for this file and thrown away, and no Metrics Book uses them. A token is its three parts joined with a dot. Serve or load keys, check each token for this stack and origin, and accept exactly those marked valid. cookies is for an app that keeps a session: each is one request, with its cookies under sent in that order. The app's own is __Host-mb_app, and some names have a character before that. Set the clock to now, and take the request, as person-1, exactly where it is marked valid.",
  contract,
  stack,
  origin,
  keys: {
    keys: [
      { kty: jwk.kty, crv: jwk.crv, x: jwk.x, kid: TRUSTED, alg: "EdDSA" },
    ],
  },
  vectors,
  cookies,
};
writeFileSync(
  fileURLToPath(new URL("../vectors.json", import.meta.url)),
  // An invisible character is written as its code.
  (await format(JSON.stringify(file), { parser: "json" })).replace(
    /[^\n -~]/gu,
    (each) => `\\u${each.charCodeAt(0).toString(16).padStart(4, "0")}`,
  ),
);
