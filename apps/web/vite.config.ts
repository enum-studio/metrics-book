import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  // No asset inlined as a data: URL, so the api's CSP needs nothing but 'self'.
  build: { assetsInlineLimit: 0 },
  test: {
    environment: "jsdom",
    // Vitest empties CSS it does not process, a ?raw import too; the custom
    // block frame writes kit.css's text, so its tests read the real one.
    css: { include: [/packages\/kit\/kit\.css/] },
    projects: [
      {
        extends: true,
        test: {
          name: "unit",
          setupFiles: ["./src/test-setup.ts"],
          include: [
            "src/**/*.test.{ts,tsx}",
            "src/**/*_security_test.{ts,tsx}",
            "scripts/**/*.test.ts",
          ],
          exclude: [...configDefaults.exclude, "**/*.stack.test.{ts,tsx}"],
        },
      },
      {
        extends: true,
        test: {
          name: "stack",
          globalSetup: ["./scripts/stack-global-setup.ts"],
          include: [
            "src/**/*.stack.test.{ts,tsx}",
            "scripts/**/*.stack.test.ts",
          ],
          fileParallelism: false,
        },
      },
    ],
  },
});
