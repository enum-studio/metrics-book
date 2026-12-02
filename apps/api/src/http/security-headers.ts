import type { MiddlewareHandler } from "hono";
import { REPORT_FRAME_POLICY } from "../spa/report-frame.js";

/**
 * What the SPA may load: itself, and nothing that runs from elsewhere. No
 * `form-action`: a form that posts here and is answered with a redirect to
 * the identity provider would be blocked by it.
 */
export const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "frame-ancestors 'none'",
].join("; ");

const REFERRER_POLICY = "strict-origin-when-cross-origin";

/**
 * The Referrer-Policy values a route may set instead of ours: none sends
 * more than ours does. `no-referrer` is not among those a page with a form
 * may use, since the browser then posts it with `Origin: null` (the origin
 * check refuses that); http_security_test.ts holds the form pages to it.
 */
const KEPT_REFERRER_POLICIES: ReadonlySet<string> = new Set([
  "no-referrer",
  "same-origin",
  "strict-origin",
  REFERRER_POLICY,
]);

/**
 * The browser's rules for every response, errors and 404s included, which is
 * why it is the first middleware: whatever a later one answers or throws
 * passes back through it.
 *
 * Our policy is always sent first, and a route's own comes after it. A
 * browser enforces every policy it is sent. The authenticated constant
 * report-frame document and the loaded static docs replace ours.
 * A route's
 * Referrer-Policy stays only if it is one of KEPT_REFERRER_POLICIES.
 */
export function securityHeaders(
  docsPolicy?: string,
  framePolicy = REPORT_FRAME_POLICY,
): MiddlewareHandler {
  return async (c, next) => {
    await next();
    const own = c.res.headers.get("content-security-policy");
    const referrer = c.res.headers.get("referrer-policy")?.trim();
    const reportFrame =
      (c.req.path === "/report-frame" ||
        c.req.path === "/report-preview-frame") &&
      c.res.status === 200 &&
      own === framePolicy;
    const docs =
      c.req.path.startsWith("/docs/") &&
      c.res.status === 200 &&
      docsPolicy !== undefined &&
      own === docsPolicy;
    c.header(
      "Content-Security-Policy",
      reportFrame ? framePolicy : docs ? docsPolicy : CONTENT_SECURITY_POLICY,
    );
    if (!reportFrame && !docs && own !== null && own !== "")
      c.header("Content-Security-Policy", own, { append: true });
    c.header("X-Frame-Options", reportFrame ? "SAMEORIGIN" : "DENY");
    c.header("X-Content-Type-Options", "nosniff");
    c.header(
      "Referrer-Policy",
      referrer !== undefined &&
        KEPT_REFERRER_POLICIES.has(referrer.toLowerCase())
        ? referrer
        : REFERRER_POLICY,
    );
  };
}
