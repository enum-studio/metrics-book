import { acceptedCodings } from "../http/compression.js";
import { getCookie } from "hono/cookie";
import { anonymousMayReach } from "../access/anonymous.js";
import type { Pool } from "pg";
import type { Logger } from "../log.js";
import type { Mode } from "../brand/load.js";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { extname, join } from "node:path";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import { type Context, Hono } from "hono";
import { sessionCookieName, type Auth } from "../auth/auth.js";
import { sessionPerson } from "../auth/authenticate.js";
import {
  asksForPage,
  redirectLegacyAccess,
  signInRedirect,
} from "../http/gate.js";
import { shellPolicy } from "../http/security-headers.js";
import { SECTIONS, type Section, served, type Ui } from "../services/ui.js";
import {
  inEndedStaticLookup,
  inStaticSessionLookup,
} from "../auth/impersonation-session.js";
import {
  definitionPath,
  inlineBlock,
  pagePathOf,
  personReadBody,
  type PageInline,
} from "./page-inline.js";
import { ANSWERED_FOR_HEADER } from "../access/reader-shape.js";

/**
 * How long the apps an open demo's visitors may open are kept in memory, since they
 * are the same for each of them. A failure is kept as long: with a Cerbos that hangs,
 * the pages wait for one question in that time and not each for its own.
 */
export const VISITOR_FRAMES_MS = 10_000;

/** How long a person's page HTML waits for the definition it carries. */
export const INLINE_WAIT_MS = 2_000;

/**
 * Asks the API, in process, what the browser's own request to `path` would
 * get: the same headers, cookie included, through every middleware.
 */
export type ApiInProcess = (c: Context, path: string) => Promise<Response>;

/** The origins of the project's apps that the person behind a request may open. */
export type FrameOrigins = (c: Context) => Promise<readonly string[]>;

/**
 * The SPA's screens: the top-level paths of the route table in
 * docs/specs/2026-10-30-phase-8-screens.md, each answered with index.html.
 * Named one by one, so /api, /brand and every other path stay the api's own.
 * Hono's `/catalog/*` matches `/catalog` too. /sign-in, /consent and /device
 * are the api's pages (app.ts) for now.
 */
export const SPA_PATHS: readonly string[] = [
  "/",
  "/catalog/*",
  "/search",
  "/inbox",
  "/requests/*",
  "/goals",
  "/saved",
  "/questions/*",
  "/reports/*",
  "/pages/*",
  "/apps/*",
  "/book/*",
  "/guides",
  "/sent",
  "/settings/*",
  "/admin/*",
];

/** The section each SPA_PATHS entry belongs to: the one place a path is tied to what shell.yml can turn off. */
export const SPA_SECTION_OF: Readonly<Record<string, Section>> = {
  "/": "home",
  "/catalog/*": "catalog",
  "/search": "search",
  "/inbox": "inbox",
  // What an assistant asks the person for, which waits in the inbox.
  "/requests/*": "inbox",
  // What the actions on the pages sent.
  "/sent": "pages",
  "/goals": "goals",
  "/saved": "saved",
  "/questions/*": "questions",
  "/reports/*": "reports",
  "/pages/*": "pages",
  "/apps/*": "apps",
  "/book/*": "book",
  // The Guides overview lists the core guides, which are pages.
  "/guides": "pages",
  "/settings/*": "settings",
  "/admin/*": "admin",
};

/**
 * The SPA_PATHS a project's ui block serves: all of them, none when `enabled`
 * is false, and otherwise those whose section is served (ui-core.ts).
 */
export function servedPaths(ui: Ui): readonly string[] {
  if (!ui.enabled) return [];
  return SPA_PATHS.filter((path) => {
    const section = SPA_SECTION_OF[path];
    return section !== undefined && served(ui, section);
  });
}

/**
 * Where a browser lands after sign-in with no return path: `/` when home is
 * served, else the first served section in SECTIONS order, else null (the
 * project serves no screens).
 */
export function landingPath(ui: Ui): string | null {
  const first = SECTIONS.find((section) => served(ui, section));
  if (first === undefined) return null;
  const path = SPA_PATHS.find((route) => SPA_SECTION_OF[route] === first);
  return path?.endsWith("/*") ? path.slice(0, -2) : (path ?? "/");
}

/**
 * Whether the served SPA_PATHS answer the path, matched as Hono matches them:
 * `/x/*` takes `/x` and everything under `/x/`. The gate sends a signed-out
 * browser to sign-in from these paths only, and a sign-in returns only to
 * them. A path of a section that is off is no screen: it answers as an unknown
 * path does.
 */
export function isScreenPath(path: string, ui: Ui): boolean {
  return servedPaths(ui).some((route) =>
    route.endsWith("/*")
      ? path === route.slice(0, -2) || path.startsWith(route.slice(0, -1))
      : path === route,
  );
}

/** Where vite puts the hashed files index.html loads. */
const ASSETS = "assets";

/** Vite's content hash before the extension, so a name never stands for other bytes. */
const HASHED = /-[A-Za-z0-9_-]{8,}\.[a-z0-9]+$/;

/** The only file types the build writes, each with the type it is sent as. Anything else stops the start. */
const ASSET_TYPES: Readonly<Record<string, string>> = {
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".svg": "image/svg+xml",
  ".png": "image/png",
};

/**
 * Whether a request names one of the build's hashed files as `/assets/:name`
 * serves it: GET or HEAD, one segment of plain characters, no `..`, a content
 * hash and a type the build writes. The public demo counts these against its
 * asset allowance rather than its request allowance; anything else, a look-alike
 * included, is an ordinary request.
 */
export function isAssetRequest(method: string, path: string): boolean {
  if (method !== "GET" && method !== "HEAD") return false;
  const prefix = `/${ASSETS}/`;
  if (!path.startsWith(prefix)) return false;
  const name = path.slice(prefix.length);
  return (
    /^[A-Za-z0-9_.-]+$/.test(name) &&
    !name.includes("..") &&
    HASHED.test(name) &&
    Object.hasOwn(ASSET_TYPES, extname(name))
  );
}

/** An SVG can carry script: opened on its own it loads nothing and runs sandboxed, as a brand SVG does. */
export const SVG_POLICY = "default-src 'none'; sandbox";

/** How a file can be sent: as built, and the compressed copies the build wrote beside it. */
type SpaFile = {
  body: Uint8Array<ArrayBuffer>;
  type: string;
  br?: Uint8Array<ArrayBuffer>;
  gzip?: Uint8Array<ArrayBuffer>;
};

/** The compressed copies the build writes beside a file (apps/web/vite.config.ts), by suffix. */
const ENCODINGS = { ".br": "br", ".gz": "gzip" } as const;
type Encoding = (typeof ENCODINGS)[keyof typeof ENCODINGS];
/** A compressed copy's bytes, decoded; zlib only decompresses in memory. */
function decode(encoding: Encoding, copy: Uint8Array): Uint8Array {
  switch (encoding) {
    case "br":
      return brotliDecompressSync(copy);
    case "gzip":
      return gunzipSync(copy);
  }
}

/**
 * The bytes to send for the request's Accept-Encoding and the coding they are
 * in: brotli, then gzip, then the file as built. A coding refused with q=0 is
 * never chosen, and a coding is named only with its own copy's bytes.
 */
export function encodedBody(
  accept: string | undefined,
  file: SpaFile,
): { body: Uint8Array<ArrayBuffer>; encoding: Encoding | null } {
  const accepted = acceptedCodings(accept);
  if (file.br !== undefined && accepted.has("br"))
    return { body: file.br, encoding: "br" };
  if (
    file.gzip !== undefined &&
    (accepted.has("gzip") || accepted.has("x-gzip"))
  )
    return { body: file.gzip, encoding: "gzip" };
  return { body: file.body, encoding: null };
}

/** The built SPA, read once at start; index is null when no build was loaded. */
export type Spa = {
  index: Uint8Array<ArrayBuffer> | null;
  assets: ReadonlyMap<string, SpaFile>;
};

/** No build: every screen path answers 404 once the principal is checked. Tests start from it. */
export const NO_SPA: Spa = { index: null, assets: new Map() };

/**
 * Reads what `pnpm --filter @metrics-book/web build` wrote: index.html and the
 * files in assets/. A request is matched against these names and never joined
 * onto the folder. A link (the folders included), a type not in ASSET_TYPES
 * or a name without a content hash stops the start rather than being served.
 */
export function loadSpa(folder: string): Spa {
  const expect = (path: string, kind: "file" | "folder") => {
    const found = lstatSync(path, { throwIfNoEntry: false });
    if (found === undefined)
      throw new Error(
        `${path} is missing: run pnpm --filter @metrics-book/web build`,
      );
    if (kind === "file" ? !found.isFile() : !found.isDirectory())
      throw new Error(`${path} is not a plain ${kind}`);
  };
  const read = (name: string): Uint8Array<ArrayBuffer> => {
    expect(join(folder, name), "file");
    return new Uint8Array(readFileSync(join(folder, name)));
  };
  expect(folder, "folder");
  const index = read("index.html");
  expect(join(folder, ASSETS), "folder");
  const assets = new Map<string, SpaFile>();
  const names = readdirSync(join(folder, ASSETS));
  const encoded = new Set(
    names.filter((name) => Object.hasOwn(ENCODINGS, extname(name))),
  );
  for (const name of names) {
    if (encoded.has(name)) continue;
    const type = ASSET_TYPES[extname(name)];
    if (type === undefined)
      throw new Error(
        `${join(folder, ASSETS, name)} is a type the SPA does not serve`,
      );
    if (!HASHED.test(name))
      throw new Error(
        `${join(folder, ASSETS, name)} has no content hash in its name`,
      );
    assets.set(name, { body: read(join(ASSETS, name)), type });
  }
  // A compressed copy is served only in place of the file it was made from,
  // so it needs that file: one standing alone stops the start.
  for (const name of encoded) {
    const suffix = extname(name) as keyof typeof ENCODINGS;
    const file = assets.get(name.slice(0, -suffix.length));
    if (file === undefined)
      throw new Error(
        `${join(folder, ASSETS, name)} is a compressed copy of no file the SPA serves`,
      );
    const encoding = ENCODINGS[suffix];
    const copy = read(join(ASSETS, name));
    // A copy that does not decode to its file's bytes would send other
    // content to the browsers that accept its coding.
    const decodes = (() => {
      try {
        return Buffer.from(decode(encoding, copy)).equals(file.body);
      } catch {
        return false;
      }
    })();
    if (!decodes)
      throw new Error(
        `${join(folder, ASSETS, name)} does not decode to the file it sits beside`,
      );
    file[encoding] = copy;
  }
  return { index, assets };
}

const THEME_HTML = new Map([
  ["light", '<html data-theme="light"'],
  ["dark", '<html data-theme="dark" class="dark"'],
]);

/**
 * The index with the theme painted on <html> before any script: the stored
 * theme, or the one mode a brand offers whatever was stored, so a dark choice
 * from before a project went light only never paints the page dark.
 */
export function indexWithTheme(
  index: Uint8Array<ArrayBuffer>,
  theme: unknown,
  modes: readonly [Mode, ...Mode[]] = ["light", "dark"],
): Uint8Array<ArrayBuffer> {
  const shown = modes.length === 1 ? modes[0] : theme;
  const fixed = typeof shown === "string" ? THEME_HTML.get(shown) : undefined;
  return fixed === undefined
    ? index
    : new TextEncoder().encode(
        new TextDecoder().decode(index).replace(/<html(?=[\s>])/i, fixed),
      );
}

/**
 * The index of a document the person opened themself: from the address bar,
 * a bookmark or a page of this origin (`Sec-Fetch-Site` none or
 * same-origin). Its `<html>` says so, and the app then sends
 * `OPENED_HERE` on its requests, so their answers may be compressed. A
 * document another site opened reads its filters from the address that site
 * chose, so it is never marked (apps/api/src/http/compression.ts).
 */
export function markOpenedHere(
  index: Uint8Array<ArrayBuffer>,
  site: string | undefined,
): Uint8Array<ArrayBuffer> {
  const opened = site?.toLowerCase();
  if (opened !== "none" && opened !== "same-origin") return index;
  return new TextEncoder().encode(
    new TextDecoder()
      .decode(index)
      .replace(/<html(?=[\s>])/i, "<html data-opened-here"),
  );
}

/**
 * The index as a stream: everything before </body> at once, so the browser
 * fetches the app while the definition is asked for, then the definition's
 * data block and the rest. No block when there is none to carry.
 */
export function withPageInline(
  index: Uint8Array<ArrayBuffer>,
  inline: () => Promise<PageInline | undefined>,
): ReadableStream<Uint8Array> | Uint8Array<ArrayBuffer> {
  const html = new TextDecoder().decode(index);
  const at = html.lastIndexOf("</body>");
  // An index with no body to end carries nothing, and nothing is asked for.
  if (at === -1) return index;
  const encoder = new TextEncoder();
  return new ReadableStream({
    async start(controller) {
      controller.enqueue(encoder.encode(html.slice(0, at)));
      const carried = await inline();
      controller.enqueue(
        encoder.encode(
          (carried === undefined ? "" : inlineBlock(carried)) + html.slice(at),
        ),
      );
      controller.close();
    },
  });
}

export async function personIndex(
  index: Uint8Array<ArrayBuffer>,
  id: string,
  pool: Pool,
  logger: Logger,
  modes: readonly [Mode, ...Mode[]] = ["light", "dark"],
): Promise<Uint8Array<ArrayBuffer>> {
  if (modes.length === 1) return indexWithTheme(index, undefined, modes);
  let theme: unknown;
  try {
    const { rows } = await pool.query<{ theme: unknown }>(
      'select theme from "user" where id = $1',
      [id],
    );
    theme = rows[0]?.theme;
  } catch {
    logger.warn(
      "A stored theme could not be read; the page will follow the system theme",
    );
    return index;
  }
  return indexWithTheme(index, theme);
}

/**
 * Screens and assets check their own session, or the explicitly allowed
 * anonymous door. A dead screen session still redirects to sign-in, so a bad
 * credential is never rescued by the public demo. Security headers come from
 * securityHeaders for every response, refusals included.
 */
export function spaRoutes(
  spa: Spa,
  auth: Auth,
  logger: Logger,
  modes: readonly [Mode, ...Mode[]],
  ui: Ui,
  api?: ApiInProcess,
  frames?: FrameOrigins,
): Hono {
  const routes = new Hono();
  /**
   * What a page may frame, or undefined without an answer. It then frames no app,
   * and opens all the same: nothing else on it rests on an app.
   */
  const frameOrigins = async (
    c: Context,
  ): Promise<readonly string[] | undefined> => {
    if (frames === undefined) return [];
    try {
      return await frames(c);
    } catch {
      logger.warn(
        "The apps a person may open could not be decided; their page frames none",
      );
      return undefined;
    }
  };
  let visitors:
    | { origins: Promise<readonly string[] | undefined>; until: number }
    | undefined;
  /** The same for an open demo's visitors, asked by one of their pages at a time. */
  const visitorOrigins = (c: Context) => {
    if (visitors === undefined || Date.now() >= visitors.until) {
      const asked = { origins: frameOrigins(c), until: Infinity };
      visitors = asked;
      void asked.origins.then(() => {
        asked.until = Date.now() + VISITOR_FRAMES_MS;
      });
    }
    return visitors.origins;
  };
  /**
   * The definition of the page a person opens, as the API answers the app's
   * own request for it, or undefined where none can be carried and the app
   * asks as it always has.
   */
  const pageInline = async (
    c: Context,
    path: string,
  ): Promise<PageInline | undefined> => {
    if (api === undefined) return undefined;
    const asked = (async () => {
      try {
        const answered = await api(c, definitionPath(path));
        const answer: unknown = JSON.parse(await answered.text());
        const read =
          answered.status === 200 && new URL(c.req.url).search === ""
            ? personReadBody(answer)
            : undefined;
        // Whom the definition was read for, as every /api/v1 answer says:
        // the app hears it as it would the answer's header.
        const reader = answered.headers.get(ANSWERED_FOR_HEADER);
        return {
          path,
          status: answered.status,
          answer,
          ...(read !== undefined && { read }),
          ...(reader !== null && { reader }),
        };
      } catch {
        logger.warn(
          "A page's definition could not be carried in its HTML; the app will ask for it",
        );
        return undefined;
      }
    })();
    // The app starts once the HTML has arrived, so a slow definition goes
    // without the block rather than holding the app back.
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => {
        logger.warn(
          "A page's definition took too long to carry in its HTML; the app will ask for it",
          { wait_ms: INLINE_WAIT_MS },
        );
        resolve(undefined);
      }, INLINE_WAIT_MS);
    });
    try {
      return await Promise.race([asked, late]);
    } finally {
      clearTimeout(timer);
    }
  };
  // Each route checks the session itself: a middleware here would be mounted
  // on every path of the app, not on these alone.
  const refusal = async (c: Context, deadGoesToSignIn = false) => {
    if (inEndedStaticLookup()) return { ended: true };
    if (
      auth.anonymous !== null &&
      anonymousMayReach(c.req.method, c.req.path, auth.guestApps) &&
      c.req.header("authorization") === undefined &&
      getCookie(c, sessionCookieName(auth)) === undefined
    )
      return { anonymous: true };
    const person = await sessionPerson(auth, c.req.raw.headers);
    if (
      (person === null || person === "removed") &&
      inStaticSessionLookup() &&
      c.req.header("authorization") === undefined
    ) {
      const context = await auth.api.impersonationEntry({
        headers: c.req.raw.headers,
      });
      if (context !== null && "ended" in context) return { ended: true };
    }
    if (person === null && deadGoesToSignIn)
      return { response: signInRedirect(c) };
    if (person === null)
      return { response: c.json({ error: "unauthorized" }, 401) };
    if (person === "removed")
      return { response: c.json({ error: "forbidden" }, 403) };
    return { person };
  };
  // A screen of a section that is off gets no route, so it answers exactly as
  // a path nothing serves does.
  for (const path of servedPaths(ui))
    routes.get(path, async (c) => {
      const refused = await refusal(c, asksForPage(c));
      if ("response" in refused) return refused.response;
      if (spa.index === null) return c.json({ error: "not_found" }, 404);
      const clean = redirectLegacyAccess(c, "access");
      if (clean !== undefined) return clean;
      // A window of another site that opened this one, or that an app opened
      // from its frame, has no hold on it. On the screens alone: a client may
      // open sign-in and consent in a window it waits for.
      c.header("Cross-Origin-Opener-Policy", "same-origin");
      // Only a person's document is marked: an anonymous visitor's answers
      // hold no one's secret, and their HTML is shared and kept. So it names
      // the apps that every visitor may open, the same for each of them, and a
      // person's, answered no-store below, the apps that person may open.
      let index: Uint8Array<ArrayBuffer>;
      /** Whether a cache may give this page to the next visitor. */
      let shared = "anonymous" in refused;
      if ("anonymous" in refused || "ended" in refused) {
        index = indexWithTheme(spa.index, undefined, modes);
        // The apps every visitor may open as a guest. No guest's id is in it.
        const origins =
          "anonymous" in refused && auth.guestApps.size > 0
            ? await visitorOrigins(c)
            : [];
        if (origins === undefined) shared = false;
        else if (origins.length > 0)
          c.header("Content-Security-Policy", shellPolicy(origins));
      } else {
        const [own, origins] = await Promise.all([
          personIndex(
            spa.index,
            refused.person.id,
            auth.deadlinePool,
            logger,
            modes,
          ),
          frameOrigins(c),
        ]);
        index = markOpenedHere(own, c.req.header("sec-fetch-site"));
        if (origins !== undefined && origins.length > 0)
          c.header("Content-Security-Policy", shellPolicy(origins));
      }
      // Only a person's session on a GET of a page: an anonymous visitor's
      // HTML is shared and kept, and a HEAD reads nothing.
      const page =
        "person" in refused &&
        c.req.method === "GET" &&
        c.req.header("authorization") === undefined
          ? pagePathOf(c.req.path)
          : null;
      if (page !== null)
        return c.body(
          withPageInline(index, () => pageInline(c, page)),
          200,
          {
            "Content-Type": "text/html; charset=utf-8",
            "Cache-Control": "no-store",
          },
        );
      return c.body(index, 200, {
        "Content-Type": "text/html; charset=utf-8",
        // Never kept, so Back after a sign-out on a shared computer cannot
        // show the last person's page. It names the build's hashed assets too.
        // Nor is a visitor's that lacks its apps because nobody could decide.
        "Cache-Control": shared ? "public, max-age=60" : "no-store",
      });
    });
  routes.get(`/${ASSETS}/:name`, async (c) => {
    const refused = await refusal(c);
    if ("response" in refused) return refused.response;
    const file = spa.assets.get(c.req.param("name"));
    if (file === undefined) return c.json({ error: "not_found" }, 404);
    const { body, encoding } = encodedBody(
      c.req.header("accept-encoding"),
      file,
    );
    return c.body(body, 200, {
      "Content-Type": file.type,
      // Caches keep one copy per coding the browser accepts.
      Vary: "Accept-Encoding",
      ...(encoding !== null && { "Content-Encoding": encoding }),
      "Cache-Control":
        "anonymous" in refused
          ? "public, max-age=31536000, immutable"
          : "private, max-age=31536000, immutable",
      ...(extname(c.req.param("name")) === ".svg" && {
        "Content-Security-Policy": SVG_POLICY,
      }),
    });
  });
  return routes;
}
