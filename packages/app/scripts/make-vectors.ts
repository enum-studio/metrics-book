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

const file = {
  about:
    "Tokens to run a check against, in any language. Test data: the keys were made for this file and thrown away, and no Metrics Book uses them. A token is its three parts joined with a dot. Serve or load keys, check each token for this stack and origin, and accept exactly those marked valid.",
  contract,
  stack,
  origin,
  keys: {
    keys: [
      { kty: jwk.kty, crv: jwk.crv, x: jwk.x, kid: TRUSTED, alg: "EdDSA" },
    ],
  },
  vectors,
};
writeFileSync(
  fileURLToPath(new URL("../vectors.json", import.meta.url)),
  await format(JSON.stringify(file), { parser: "json" }),
);
