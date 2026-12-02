import js from "@eslint/js";
import { defineConfig, globalIgnores } from "eslint/config";
import globals from "globals";
import tseslint from "typescript-eslint";

export default defineConfig([
  globalIgnores([
    "**/node_modules/**",
    "**/.venv/**",
    "**/dist/**",
    "**/.astro/**",
    "**/coverage/**",
    "**/target/**",
    "**/dbt_packages/**",
    ".metrics_book/state/**",
    // The SPA's OpenAPI types are generated and can contain lint-invalid unions.
    "apps/web/src/api/schema.d.ts",
    ".claude/worktrees/**",
  ]),
  {
    files: ["**/*.{js,mjs,cjs}"],
    extends: [js.configs.recommended],
    languageOptions: { globals: globals.node },
  },
  {
    files: ["apps/**/*.ts", "apps/**/*.tsx"],
    extends: [tseslint.configs.strictTypeChecked],
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
  },
]);
