import { defineConfig } from "vite";

export default defineConfig({
  // The port is part of the redirect URI access/apps.yml declares, so Vite
  // stops rather than move to another port when this one is taken.
  server: { host: "localhost", port: 5173, strictPort: true },
  preview: { host: "localhost", port: 5173, strictPort: true },
});
