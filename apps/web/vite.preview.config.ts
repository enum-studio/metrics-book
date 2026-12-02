import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [react()],
  base: "/report-preview/",
  build: {
    outDir: "dist/preview",
    assetsInlineLimit: 0,
    rolldownOptions: { input: "preview.html" },
  },
});
