import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  projectFileValidator,
  readAccessFile,
} from "../access/project-access.js";

/** The sign-in options a project may declare, as stack.yml names them. */
export const SIGN_IN_PROVIDERS = [
  "google",
  "microsoft",
  "oidc",
  "password",
] as const;
export type SignInProviderName = (typeof SIGN_IN_PROVIDERS)[number];

/** The options that sign in through another site, each needing its client. */
export const CLIENT_PROVIDERS = ["google", "microsoft", "oidc"] as const;

/**
 * What stack.yml's sign_in block says: which options the sign-in page shows,
 * in that order, and what the OIDC button is called.
 */
export type SignInDeclaration = {
  providers: readonly SignInProviderName[];
  oidcLabel?: string;
};

/**
 * stack.yml's sign_in, as stack.schema.json in the CLI says it; the api's
 * config.test.ts fails while the two differ. The label is shown on a button,
 * so it holds no control, format or direction character, and no space at
 * either end.
 */
export const SIGN_IN_SCHEMA = {
  description:
    "The sign-in options the sign-in page shows, in this order. Google, Microsoft and OIDC each need their client id and secret, and a client that is set must be declared here. password is email and password sign-in: it needs no client, is on only when declared, and has no sign-up (an admin issues each person a one-time link with mb access password-link). Without this block, every option whose client is set is shown and password sign-in is off. The development sign-in is never declared: it opens only in development, on a loopback address.",
  type: "object",
  additionalProperties: false,
  required: ["providers"],
  properties: {
    providers: {
      description:
        "google, microsoft, oidc and password, each at most once, in the order the page shows them. An empty list shows none.",
      type: "array",
      uniqueItems: true,
      maxItems: 4,
      items: { enum: [...SIGN_IN_PROVIDERS] },
    },
    oidc_label: {
      description:
        "The name on the OIDC button, after Continue with, like Acme SSO. Only with oidc in providers. Default: OIDC_PROVIDER_ID.",
      type: "string",
      minLength: 1,
      maxLength: 40,
      pattern:
        "^[^\\s\\x00-\\x1f\\x7f-\\x9f\\xad\\u061c\\u180e\\u200b-\\u200f\\u2028-\\u202e\\u2060-\\u206f\\ufeff\\ufff9-\\ufffb](?:[^\\x00-\\x1f\\x7f-\\x9f\\xad\\u061c\\u180e\\u200b-\\u200f\\u2028-\\u202e\\u2060-\\u206f\\ufeff\\ufff9-\\ufffb]*[^\\s\\x00-\\x1f\\x7f-\\x9f\\xad\\u061c\\u180e\\u200b-\\u200f\\u2028-\\u202e\\u2060-\\u206f\\ufeff\\ufff9-\\ufffb])?(?![\\s\\S])",
    },
  },
} as const;

const validator = projectFileValidator<{
  sign_in?: { providers: SignInProviderName[]; oidc_label?: string };
}>({
  type: "object",
  properties: { sign_in: SIGN_IN_SCHEMA },
});

/**
 * stack.yml's sign_in block, or null when the project declares none. The
 * image always holds stack.yml (api.Dockerfile); a project root without one
 * declares nothing, like a stack.yml without the block.
 */
export function readSignInDeclaration(
  projectRoot: string,
): SignInDeclaration | null {
  if (!existsSync(join(projectRoot, "stack.yml"))) return null;
  const block = readAccessFile(projectRoot, "stack.yml", validator).sign_in;
  if (block === undefined) return null;
  if (block.oidc_label !== undefined && !block.providers.includes("oidc"))
    throw new Error(
      "stack.yml: sign_in.oidc_label names the OIDC button, but sign_in.providers does not declare oidc: add oidc to sign_in.providers, or remove oidc_label",
    );
  return {
    providers: block.providers,
    ...(block.oidc_label !== undefined && { oidcLabel: block.oidc_label }),
  };
}
