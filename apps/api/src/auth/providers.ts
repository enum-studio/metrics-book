import { asciiLowercase } from "../access/project-access.js";
import type { SignInProviderName } from "./sign-in-declaration.js";
import type { BetterAuthOptions } from "better-auth";
import type { GenericOAuthConfig } from "better-auth/plugins/generic-oauth";
import { decodeJwt } from "jose";

/** The providers people sign in with, each on only when config.ts found its client. */
export type SignInProviders = {
  google?: { clientId: string; clientSecret: string };
  /** Always one organisation's tenant, a GUID; never common or organizations. */
  microsoft?: { clientId: string; clientSecret: string; tenantId: string };
  /** The organisation's own OpenID provider (Okta, Entra, Keycloak), found from its issuer. */
  oidc?: {
    id: string;
    issuer: URL;
    clientId: string;
    clientSecret: string;
    /** The endpoints start-up checked (oidc-discovery.ts), which Better Auth then uses as given. */
    endpoints?: { authorization: string; token: string };
    /** stack.yml's sign_in.oidc_label: the button's name. Default: the id. */
    label?: string;
  };
  /**
   * Email and password sign-in, on only when stack.yml's sign_in.providers
   * declares password (auth/password.ts). It needs no client.
   */
  password?: true;
  /**
   * stack.yml's sign_in.providers: the order the sign-in page shows them in.
   * Absent when the project declares no sign_in block.
   */
  order?: readonly SignInProviderName[];
};

/**
 * Better Auth's ids for the declared providers, in the declared order: the
 * OIDC provider's id is OIDC_PROVIDER_ID. Undefined when nothing is declared.
 */
export function signInOrderOf(
  providers: SignInProviders,
): readonly string[] | undefined {
  return providers.order?.map((name) =>
    name === "oidc" ? (providers.oidc?.id ?? name) : name,
  );
}

/**
 * What one sign-in proves about a person, beyond the email, as the database matcher
 * reads it. Kept on the user row and written again at every sign-in, so the
 * check on each new session reads what the provider said last.
 * emailVerifiedAtSignIn is ours, not Better Auth's emailVerified: that one
 * stays true once set for an address, whatever a later sign-in says.
 */
export type SignInFacts = {
  emailVerifiedAtSignIn: boolean;
  domainVerified: boolean;
  groups: string[];
  provider: string;
};

/** Google proves the domain only through hd, a Workspace account's own domain. */
export function googleFacts(claims: {
  email?: unknown;
  email_verified?: unknown;
  hd?: unknown;
}): SignInFacts {
  const emailVerified =
    claims.email_verified === true && safeEmailFolding(claims.email);
  const domain =
    typeof claims.email === "string" ? domainOf(claims.email) : undefined;
  return {
    emailVerifiedAtSignIn: emailVerified,
    domainVerified:
      emailVerified &&
      typeof claims.hd === "string" &&
      domainOf(`@${claims.hd}`) === domain,
    groups: [],
    provider: "google",
  };
}

/**
 * Entra's email is the mail attribute, which an admin can set to any domain,
 * and a guest carries the tenant that invited them. So the address is vouched
 * for only when the token is the configured tenant's, says its owner verified
 * the domain (xms_edov) and belongs to a member (acct 0). A token without
 * those optional claims proves nothing (docs/decisions/auth.md).
 */
export function microsoftFacts(
  claims: {
    email?: unknown;
    tid?: unknown;
    xms_edov?: unknown;
    acct?: unknown;
  },
  tenantId: string,
): SignInFacts {
  const verified =
    claims.tid === tenantId &&
    claims.xms_edov === true &&
    claims.acct === 0 &&
    safeEmailFolding(claims.email);
  return {
    emailVerifiedAtSignIn: verified,
    domainVerified: verified,
    groups: [],
    provider: "microsoft",
  };
}

/** The organisation's own provider vouches for its domain by verifying the email. */
function oidcFacts(
  provider: string,
  claims: Record<string, unknown>,
): SignInFacts {
  const emailVerified =
    claims.email_verified === true && safeEmailFolding(claims.email);
  return {
    emailVerifiedAtSignIn: emailVerified,
    domainVerified: emailVerified,
    groups: Array.isArray(claims.groups)
      ? claims.groups.filter((group) => typeof group === "string")
      : [],
    provider,
  };
}

// Better Auth lowercases before its hooks; prevent Unicode folding onto another address.
function safeEmailFolding(email: unknown): boolean {
  return (
    typeof email === "string" && email.toLowerCase() === asciiLowercase(email)
  );
}

function domainOf(email: string): string {
  return email
    .slice(email.lastIndexOf("@") + 1)
    .replace(/[A-Z]/g, (letter) => letter.toLowerCase());
}

export function socialProvidersFor(
  providers: SignInProviders,
): NonNullable<BetterAuthOptions["socialProviders"]> {
  const { google, microsoft } = providers;
  return {
    ...(google && {
      google: {
        ...google,
        // Google otherwise signs in with the browser's default account, so a
        // person signed in to several accounts could never pick another one.
        prompt: "select_account",
        disableIdTokenSignIn: true,
        overrideUserInfoOnSignIn: true,
        mapProfileToUser: (profile) => googleFacts(profile),
      },
    }),
    ...(microsoft && {
      microsoft: {
        ...microsoft,
        // As for Google: let a person with several accounts choose one.
        prompt: "select_account",
        disableIdTokenSignIn: true,
        disableProfilePhoto: true,
        overrideUserInfoOnSignIn: true,
        mapProfileToUser: (profile) =>
          microsoftFacts(profile, microsoft.tenantId),
      },
    }),
  };
}

/**
 * Static, from the environment: the discovery URL is the operator's issuer,
 * never one a client names. Better Auth checks the ID token against the
 * issuer's keys, audience and nonce before getUserInfo runs, and refuses to
 * use the provider at all without them. Only the ID token is read, never the
 * userinfo endpoint, so the groups are what the signed token says.
 */
export function oidcProviderFor(
  oidc: NonNullable<SignInProviders["oidc"]>,
): GenericOAuthConfig {
  return {
    providerId: oidc.id,
    ...(oidc.label !== undefined && { name: oidc.label }),
    clientId: oidc.clientId,
    clientSecret: oidc.clientSecret,
    // Better Auth takes the issuer and keys that verify ID tokens from its own
    // discovery only, and fills the endpoints it was not given from it. So the
    // endpoints start-up checked are given, and main.ts holds its copy of the
    // issuer and keys to the checked ones (confirmBuiltProvider).
    discoveryUrl: `${oidc.issuer.href.replace(/\/$/, "")}/.well-known/openid-configuration`,
    authorizationUrl: oidc.endpoints?.authorization,
    tokenUrl: oidc.endpoints?.token,
    requireIdTokenVerification: true,
    // Sign-out would answer with the end_session_endpoint Better Auth found,
    // which nothing checks. It ends only the api's own session.
    disableProviderLogout: true,
    scopes: ["openid", "email", "profile"],
    overrideUserInfo: true,
    getUserInfo: (tokens) => {
      if (tokens.idToken === undefined) return Promise.resolve(null);
      const claims = decodeJwt(tokens.idToken);
      return Promise.resolve({
        ...claims,
        id: claims.sub ?? "",
        email: typeof claims.email === "string" ? claims.email : null,
        emailVerified: claims.email_verified === true,
      });
    },
    mapProfileToUser: (profile) => oidcFacts(oidc.id, profile),
  };
}
