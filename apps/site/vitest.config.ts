import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: [
      "src/**/*.test.ts",
      "src/**/*_security_test.ts",
      "scripts/**/*.test.ts",
    ],
  },
});
