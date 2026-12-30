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
    "apps/site/editions/**",
    "**/coverage/**",
    "**/target/**",
    "**/dbt_packages/**",
    ".metrics_book/state/**",
    // The /api/v1 types are generated and can contain lint-invalid unions.
    "packages/client/src/schema.d.ts",
    ".claude/worktrees/**",
  ]),
  {
    files: ["**/*.{js,mjs,cjs}"],
    extends: [js.configs.recommended],
    languageOptions: { globals: globals.node },
  },
  {
    // The navigation scripts mb copies into a project run in the browser, in
    // the frame of apps/web/src/shell/nav-frame.
    files: ["apps/cli/src/metrics_book/assets/shell/*.js"],
    languageOptions: {
      globals: { document: "readonly", mb: "readonly", Anfra: "readonly" },
    },
  },
  {
    // Draws the site's films in a browser page that films.py opens.
    files: ["apps/site/scripts/films/film.js"],
    languageOptions: { globals: { ...globals.browser, FILM: "readonly" } },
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
  {
    // A navigation template draws the object it is given. It reads the
    // contract, the icons and its own folder, and calls nothing
    // (docs/specs/2026-12-23-parts-and-templates.md, D3).
    files: ["apps/web/src/shell/nav-templates/**/*.{ts,tsx}"],
    ignores: ["**/*.test.{ts,tsx}"],
    rules: {
      "no-restricted-syntax": [
        "error",
        // esquery reads no slash inside a regex, so it is written \u002F.
        ...[
          "ImportDeclaration[source.value!=/^(react|lucide-react|\\.\\u002F[\\w-]+|\\.\\.\\u002Fnav-contract\\u002F(types|words))$/]",
          "ImportExpression",
          "TSImportEqualsDeclaration",
          "ExportAllDeclaration",
          "ExportNamedDeclaration[source]",
        ].map((selector) => ({
          selector,
          message:
            "A navigation template imports react, lucide-react, ../nav-contract/types, ../nav-contract/words and its own folder. Ask the host for the rest through NavHost (host.ts).",
        })),
        {
          selector: "JSXOpeningElement[name.name=/^(a|form|iframe|script)$/]",
          message:
            "A navigation template makes no link, form or frame of its own. Draw an entry with mb.Link (host.ts).",
        },
      ],
      "no-restricted-globals": [
        "error",
        ...[
          "fetch",
          "XMLHttpRequest",
          "WebSocket",
          "EventSource",
          "localStorage",
          "sessionStorage",
          "indexedDB",
          "navigator",
          "location",
          "history",
          "window",
          "document",
          "globalThis",
          // Other names for the window, and ways to send or open.
          "self",
          "top",
          "parent",
          "frames",
          "open",
          "Image",
          "Worker",
          "BroadcastChannel",
        ].map((name) => ({
          name,
          message:
            "A navigation template is given what it draws and makes no call, stores nothing and opens nothing. Ask the host through NavHost (host.ts).",
        })),
      ],
    },
  },
]);
