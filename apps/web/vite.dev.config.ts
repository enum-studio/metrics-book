import { defineConfig } from "vite";
import base from "./vite.config";

/**
 * The SPA with hot reload against a running `mb dev up` stack. Vite answers
 * the screens and the source; every other path goes to the api, so the
 * session cookie, /api, /brand and the sign-in pages are the stack's own.
 * Sign in on the api's port first; the cookie is the same on localhost.
 */
const api = process.env.MB_DEV_API ?? "http://localhost:3100";
/** The top-level routes Vite answers with the SPA; the router's own list must fit it. */
export const screens =
  /^\/($|catalog|search|inbox|requests|sent|goals|saved|questions|reports|pages|apps|settings|admin|book|guides)/;
const vite = /^\/(src\/|@|node_modules\/|__vite)/;
const port = 5173;
// A write from this dev server reaches the api as same-origin. Any other
// Origin passes through untouched, so the api's cross-site check refuses it.
const own = `http://localhost:${String(port)}`;

export default defineConfig({
  ...base,
  server: {
    port,
    strictPort: true,
    // Native file events go missing in a git worktree under a dot folder; polling sees every save.
    watch: { usePolling: true, interval: 300 },
    proxy: {
      "^/.*": {
        target: api,
        changeOrigin: true,
        bypass: (request) => {
          const path = request.url ?? "/";
          if (vite.test(path)) return path;
          if (
            screens.test(path) &&
            request.headers.accept?.includes("text/html")
          )
            return "/index.html";
          return undefined;
        },
        configure: (proxy) => {
          proxy.on("proxyReq", (outgoing) => {
            if (outgoing.getHeader("origin") === own)
              outgoing.setHeader("origin", api);
          });
        },
      },
    },
  },
});
