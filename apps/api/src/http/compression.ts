import { Duplex } from "node:stream";
import { constants, createBrotliCompress, createGzip } from "node:zlib";
import type { Context, MiddlewareHandler } from "hono";
import type { AppEnv } from "../app.js";
import { AUTH_BASE_PATH } from "../auth/routes.js";
import { bearerCredential, isCrossSite } from "./same-origin.js";

/**
 * The header the web app sends on every request from a document the person
 * opened themself, from the address bar, a bookmark or the app's own link
 * (`data-opened-here` on its `<html>`, set by apps/api/src/spa/spa.ts). Only
 * a script of the api's own origin can send it: a navigation sends no such
 * header, and another site's script cannot send it with a cookie.
 */
export const OPENED_HERE = "x-opened-here";

/** A content coding the api sends: brotli, else gzip. */
export type Coding = "br" | "gzip";

/** The codings an Accept-Encoding header accepts; a coding with q=0 is refused. */
export function acceptedCodings(accept: string | undefined): Set<string> {
  return new Set(
    (accept ?? "").split(",").flatMap((entry) => {
      const [coding = "", ...parameters] = entry
        .trim()
        .toLowerCase()
        .split(";");
      const refused = parameters.some((parameter) =>
        /^q=0(?:\.0{0,3})?$/.test(parameter.trim()),
      );
      return coding === "" || refused ? [] : [coding.trim()];
    }),
  );
}

/** The coding to send for an Accept-Encoding header: brotli, then gzip, or none. */
export function chosenCoding(accept: string | undefined): Coding | null {
  const accepted = acceptedCodings(accept);
  if (accepted.has("br")) return "br";
  if (accepted.has("gzip") || accepted.has("x-gzip")) return "gzip";
  return null;
}

/**
 * An answer that declares a length under this goes as it is: it fits the
 * first round trip of a new connection either way. An answer without one,
 * streamed or built in memory, is compressed whatever its size.
 */
export const COMPRESS_MIN_BYTES = 1024;

/** The api's own text answers; a built asset arrives already compressed. */
const TEXT =
  /^(?:application\/(?:json|x-ndjson|problem\+json)|text\/(?:html|csv|markdown|plain))\s*(?:;|$)/iu;
const NO_TRANSFORM = /(?:^|,)\s*no-transform\s*(?:,|$)/iu;
const VARIES_BY_CODING = /(?:^|,)\s*(?:accept-encoding|\*)\s*(?:,|$)/iu;

/**
 * Compresses the api's text answers (JSON, NDJSON, HTML, CSV, Markdown, plain
 * text) for a client that accepts brotli or gzip, so a large answer takes
 * fewer round trips on a new connection. An answer that declares a length
 * under `COMPRESS_MIN_BYTES` goes as it is. Each piece is flushed through as
 * it is written, so a page read's line or a screen's head reaches the client
 * at once. Better Auth's answers under /api/auth are never compressed: they
 * carry session tokens beside text a sign-in form sends, which is what a
 * compression side channel (BREACH) needs. Nor is a browser's request with
 * the reader's cookie that another site could have started (`mayCompress`):
 * a data answer is the reader's secret beside the filters the request names
 * (docs/security/threat_model.md, B1).
 */
export function compression(): MiddlewareHandler {
  return async (c, next) => {
    await next();
    const response = c.res;
    const type = response.headers.get("content-type") ?? "";
    if (!TEXT.test(type) || response.headers.has("content-encoding")) return;
    if (
      c.req.path === AUTH_BASE_PATH ||
      c.req.path.startsWith(`${AUTH_BASE_PATH}/`)
    )
      return;
    if (!mayCompress(c)) return;
    const vary = response.headers.get("vary");
    if (vary === null || !VARIES_BY_CODING.test(vary))
      c.header(
        "vary",
        vary === null ? "Accept-Encoding" : `${vary}, Accept-Encoding`,
      );
    if (
      c.req.method === "HEAD" ||
      response.body === null ||
      // A refusal or a failure is small and gains nothing; only an answer is.
      response.status < 200 ||
      response.status >= 300 ||
      response.status === 204 ||
      response.status === 206 ||
      NO_TRANSFORM.test(response.headers.get("cache-control") ?? "")
    )
      return;
    const coding = chosenCoding(c.req.header("accept-encoding"));
    if (coding === null) return;
    const length = response.headers.get("content-length");
    if (length !== null && Number(length) < COMPRESS_MIN_BYTES) return;
    // The body is never read here: a streamed answer writes only once its
    // headers are sent, and each piece is flushed through as it is written.
    send(c, response.body as ReadableStream<Uint8Array>, coding);
  };
}

/**
 * Whether an answer's size may move with what it holds. A compression side
 * channel needs a request another site can start, with the reader's
 * credential, about text the attacker chose. So a browser's request with the
 * reader's cookie is compressed only when it cannot have been started from
 * another site: a navigation the person made (`Sec-Fetch-Site` same-origin,
 * or none on GET), or the web app's own request from a document the person
 * opened (`OPENED_HERE`). A document another site opened is not one: it reads
 * its filters from the address that site chose. A bearer credential is sent
 * only by its own client, a request without the reader's credential holds no
 * secret of theirs, and a client that sends no `Sec-Fetch-Site` is no
 * browser.
 */
function mayCompress(c: Context): boolean {
  if (bearerCredential(c)) return true;
  const variables: Partial<AppEnv["Variables"]> = c.var;
  if (
    c.req.header("cookie") === undefined ||
    variables.principal?.kind === "anonymous"
  )
    return true;
  if (c.req.header("sec-fetch-site") === undefined) return true;
  if (isCrossSite(c, { navigation: true })) return false;
  return (
    c.req.header("sec-fetch-mode")?.toLowerCase() === "navigate" ||
    c.req.header(OPENED_HERE) === "1"
  );
}

function send(c: Context, body: ReadableStream<Uint8Array>, coding: Coding) {
  c.res = new Response(body.pipeThrough(compressor(coding)), c.res);
  c.res.headers.delete("content-length");
  c.res.headers.set("content-encoding", coding);
  const etag = c.res.headers.get("etag");
  if (etag !== null && !etag.startsWith("W/"))
    c.res.headers.set("etag", `W/${etag}`);
}

/**
 * Each piece written is flushed through, so a streamed line is never held
 * back for more input. Brotli at quality 4 is about as fast as gzip's
 * default and smaller on JSON; its default, 11, is for files built ahead.
 */
function compressor(coding: Coding) {
  const zlib =
    coding === "br"
      ? createBrotliCompress({
          flush: constants.BROTLI_OPERATION_FLUSH,
          params: {
            [constants.BROTLI_PARAM_QUALITY]: 4,
            // A 256 KiB window, not 4 MiB: a slow reader holds less.
            [constants.BROTLI_PARAM_LGWIN]: 18,
          },
        })
      : createGzip({ flush: constants.Z_SYNC_FLUSH });
  return Duplex.toWeb(zlib) as unknown as ReadableWritablePair<
    Uint8Array,
    Uint8Array
  >;
}
