import { createHash } from "node:crypto";
import { lstat, readdir, readFile } from "node:fs/promises";
import { extname, join } from "node:path";
import { Hono } from "hono";

type DocsFile = {
  readonly body: Uint8Array<ArrayBuffer>;
  readonly type: string;
};
export type DocsSite = {
  readonly files: ReadonlyMap<string, DocsFile>;
  readonly contentSecurityPolicy: string;
};

const FILE_TYPES: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".webp": "image/webp",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".wasm": "application/wasm",
  ".pf_meta": "application/octet-stream",
  ".pf_index": "application/octet-stream",
  ".pf_fragment": "application/octet-stream",
  ".pagefind": "application/octet-stream",
  ".txt": "text/plain; charset=utf-8",
  // Each page's Markdown copy for agents (apps/docs/src/lib/llms.ts).
  ".md": "text/markdown; charset=utf-8",
  ".xml": "application/xml",
  ".ico": "image/x-icon",
};

const MAX_DOCS_BYTES = 64 * 1024 * 1024;
const MAX_DOCS_FILES = 5000;

export async function loadDocs(
  folder: string | undefined,
): Promise<DocsSite | null> {
  if (folder === undefined) return null;
  try {
    await lstat(folder);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT")
      return null;
    throw error;
  }
  const files = new Map<string, DocsFile>();
  const hashes = new Set<string>();
  let totalBytes = 0;
  const walk = async (path: string, requestPath: string): Promise<void> => {
    const stat = await lstat(path);
    if (stat.isDirectory()) {
      for (const name of (await readdir(path)).sort())
        await walk(join(path, name), `${requestPath}/${name}`);
      return;
    }
    const type = FILE_TYPES[extname(path)];
    if (!stat.isFile() || type === undefined)
      throw new Error(`${path} is not a plain docs file of an allowed type`);
    const count = files.size + 1;
    if (count > MAX_DOCS_FILES)
      throw new Error(
        `${folder}: docs file count ${String(count)} exceeds ${String(MAX_DOCS_FILES)}`,
      );
    totalBytes += stat.size;
    if (totalBytes > MAX_DOCS_BYTES)
      throw new Error(
        `${folder}: docs bytes ${String(totalBytes)} exceeds ${String(MAX_DOCS_BYTES)}`,
      );
    const body = await readFile(path);
    files.set(requestPath, { body: new Uint8Array(body), type });
    if (extname(path) === ".html")
      for (const script of body
        .toString()
        .matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)) {
        if (!/(?:^|\s)src\s*=/i.test(script[1] ?? ""))
          hashes.add(
            `'sha256-${createHash("sha256")
              .update(script[2] ?? "")
              .digest("base64")}'`,
          );
      }
  };
  await walk(folder, "/docs");
  return {
    files,
    contentSecurityPolicy: [
      "default-src 'none'",
      ["script-src 'self' 'wasm-unsafe-eval'", ...hashes].join(" "),
      "style-src 'self' 'unsafe-inline'",
      "img-src 'self' data:",
      "font-src 'self'",
      "connect-src 'self'",
      "base-uri 'none'",
      "form-action 'none'",
      "frame-ancestors 'none'",
    ].join("; "),
  };
}

export function docsRoute(site: DocsSite | null): Hono {
  const routes = new Hono();
  routes.on(["GET", "HEAD"], ["/docs", "/docs/*"], (c) => {
    c.header("Cache-Control", "no-cache");
    if (site === null) return c.text("Not Found", 404);
    if (c.req.path === "/docs") return c.redirect("/docs/", 308);
    const path = c.req.path.endsWith("/")
      ? `${c.req.path}index.html`
      : c.req.path;
    const file = site.files.get(path);
    if (file === undefined) return c.text("Not Found", 404);
    return c.body(file.body, 200, {
      "Content-Type": file.type,
      "Content-Security-Policy": site.contentSecurityPolicy,
      "Cache-Control": c.req.path.startsWith("/docs/_astro/")
        ? "public, max-age=31536000, immutable"
        : "no-cache",
    });
  });
  return routes;
}
