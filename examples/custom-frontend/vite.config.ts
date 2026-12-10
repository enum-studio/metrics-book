import { fileURLToPath } from "node:url";
import { defineConfig, loadEnv } from "vite";

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, fileURLToPath(new URL(".", import.meta.url)));
  // The same stack config.ts calls: VITE_METRICS_BOOK_URL, or the local one.
  const stack = new URL(env.VITE_METRICS_BOOK_URL ?? "http://localhost:8787")
    .origin;
  return {
    plugins: [
      {
        // The page holds the person's tokens in memory, so it runs only its
        // own scripts and talks only to itself and the stack: a script
        // someone slips in could neither load more code nor send a token
        // anywhere else. A server that sends its own Content-Security-Policy
        // header can add frame-ancestors, which a meta tag cannot carry.
        name: "content-security-policy",
        transformIndexHtml: () => [
          {
            tag: "meta",
            attrs: {
              "http-equiv": "Content-Security-Policy",
              content: `default-src 'self'; connect-src 'self' ${stack}; base-uri 'self'; form-action 'self'`,
            },
            injectTo: "head-prepend" as const,
          },
        ],
      },
    ],
    // The port is part of the redirect URI apps.yml declares, so Vite stops
    // rather than move to another port when this one is taken.
    server: { host: "localhost", port: 5173, strictPort: true },
    preview: { host: "localhost", port: 5173, strictPort: true },
  };
});
