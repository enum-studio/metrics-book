import type { Context, Env, MiddlewareHandler } from "hono";

/** The methods a person's own navigation, from the address bar or a bookmark, uses. */
const NAVIGATION = new Set(["GET", "HEAD"]);

export type CrossSiteRule = {
  /**
   * The api's public origin. A sent Origin other than it, compared as the
   * exact string, is refused too: a browser sends the page's origin, and no
   * page of ours sends another.
   */
  origin?: string;
  /**
   * Whether `Sec-Fetch-Site: none`, a person's own navigation, passes. It
   * passes only on GET and HEAD, and only on reads a person may open by
   * hand; a browser never sends it on a fetch from a page.
   */
  navigation?: boolean;
};

/**
 * Whether a request comes from another site's page, which could make a
 * visitor's browser send it with their cookie and act as them. A browser
 * says where a request comes from in `Sec-Fetch-Site`; any sent value other
 * than `same-origin` is refused, an empty one included, except `none` where
 * the rule allows navigation. A client that sends neither header, such as
 * `mb`, MCP or a service account with a bearer token, is no browser and
 * passes. The global Origin guard (origin-check.ts) refuses a write with a
 * session cookie and no Origin; this rule adds the fetch site and the reads.
 */
export function isCrossSite(c: Context, rule: CrossSiteRule = {}): boolean {
  const site = c.req.header("sec-fetch-site")?.toLowerCase();
  if (
    site !== undefined &&
    site !== "same-origin" &&
    !(
      rule.navigation === true &&
      site === "none" &&
      NAVIGATION.has(c.req.method)
    )
  )
    return true;
  const sent = c.req.header("origin");
  return (
    rule.origin !== undefined && sent !== undefined && sent !== rule.origin
  );
}

/**
 * Whether the request names a bearer credential. authenticate then decides by
 * that token alone and never reads the session cookie beside it; an empty
 * Authorization header is no bearer, since a closed instance reads the cookie
 * then. Another site's page cannot make a browser send a token it does not
 * hold, so the cross-site rule, which guards the ambient cookie, does not
 * apply to it. A declared app's page sends `Sec-Fetch-Site: cross-site` or
 * `same-site` and its own Origin with every request, beside its own token.
 */
export function bearerCredential(c: Context): boolean {
  const authorization = c.req.header("authorization");
  return authorization !== undefined && authorization !== "";
}

export type SameOriginOptions<E extends Env> = CrossSiteRule & {
  /** The api's public origin; every route behind this middleware checks it. */
  origin: string;
  /**
   * Whether the rule applies to this request, beside the bearer exemption
   * (bearerCredential), which always holds. Every other request when unset.
   * Set only where a credential is never a browser's, and say why there.
   */
  applies?: (c: Context<E>) => boolean;
  /** The route's own refusal, a 403 in the shape its clients already read. */
  refuse: (c: Context<E>) => Response | Promise<Response>;
};

/**
 * Refuses a cross-site request (see `isCrossSite`) with the route's refusal,
 * unless it names a bearer credential (bearerCredential): the rule guards the
 * session cookie, which such a request never uses. Mount it after the
 * credential middleware, so a request is authenticated before it is refused
 * and a stranger learns nothing more from the 403.
 */
export function sameOrigin<E extends Env>(
  options: SameOriginOptions<E>,
): MiddlewareHandler<E> {
  return async (c, next) => {
    if (
      !bearerCredential(c) &&
      (options.applies?.(c) ?? true) &&
      isCrossSite(c, options)
    )
      return options.refuse(c);
    await next();
  };
}
