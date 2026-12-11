import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { afterAll, expect, it } from "vitest";
import { assertUnitImports } from "./unit-project.js";
import UNIT from "./unit-files.json" with { type: "json" };

const folder = mkdtempSync("../../.metrics_book/state/unit-imports-");
afterAll(() => {
  rmSync(folder, { recursive: true });
});
for (const name of [
  "test/database.ts",
  "test/worker-database.ts",
  "src/db/schema.ts",
  "probe_security_test.ts",
]) {
  const path = join(folder, name);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, "export {};");
}
it.each([
  "import 'pg'",
  "export * from 'postgres'",
  "require('pg-pool')",
  "import('./test/database.js')",
  "import './test/worker-database.js'",
  "import './src/db/schema.js'",
  "import './probe_security_test.js'",
  "import 'PG'",
  "import './src/DB/schema.js'",
  `import ${JSON.stringify(resolve(folder, "probe_security_test.ts"))}`,
  "import 'file:///tmp/unit-module.js'",
  "import { createRequire as load } from 'node:module'",
  "vi.importActual('./helper.js')",
  "vi.importMock('./helper.js')",
  "vi['importMock']('./helper.js')",
  "import(moduleName)",
  "import 'child_process'",
  "import 'node:child_process'",
  "import 'testcontainers'",
  "import '@testcontainers/postgresql'",
  'process.getBuiltinModule("child_process")',
  "vi.mock('./helper.js', async (orig) => orig())",
  "vi.doMock('./helper.js', async (orig) => orig())",
  "vi[k]('./helper.js')",
  `new Function("return import('pg')")`,
  `eval("import('pg')")`,
  'new Worker(new URL("../db/schema.js", import.meta.url))',
  "import 'worker_threads'",
  "import 'node:worker_threads'",
  `Reflect.get(vi, "importActual")('./src/db/schema.js')`,
  `Reflect.get(vi, "mock")('./src/db/schema.js', async (orig) => orig())`,
  "(vi).mock('./src/db/schema.js', async (orig) => orig())",
  "const v = vi; v.mock('./src/db/schema.js', async (orig) => orig())",
  "const { mock } = vi; mock('./src/db/schema.js', async (orig) => orig())",
  "import { vi as v } from 'vitest'; v.mock('./src/db/schema.js', async (orig) => orig())",
  "V.vi.mock('./src/db/schema.js', async (orig) => orig())",
  "globalThis.vi.mock('./src/db/schema.js', async (orig) => orig())",
  "import * as V from 'vitest'; V.vi.mock('./src/db/schema.js', async (orig) => orig())",
  "const v = vitest",
  'Reflect.get(globalThis, "eval")',
  'Reflect.get(process, "getBuiltinModule")',
  'Reflect.get(vi, "doMock")',
  'process["getBuiltin" + "Module"]("child_process")',
  'globalThis["ev" + "al"]("import(\'pg\')")',
  "(() => {}).constructor(\"return import('pg')\")()",
  '(() => {})["constructor"]("return import(\'pg\')")()',
  "require(moduleName)",
  "require('vitest', moduleName)",
  "import('vitest', moduleName)",
  "require(`vitest`)",
  "import(`vitest`)",
  "import { sys } from 'typescript'; sys.require('.', 'pg')",
  "(process as never).binding('tcp_wrap')",
  "process.dlopen(module, 'addon.node')",
  "Object.getOwnPropertyDescriptor(Reflect, 'get')",
  "(globalThis as never)[name]",
  "globalThis![name]",
  "(globalThis satisfies object)[name]",
  "global[name]",
  "self[name]",
  "new (f).constructor('return 1')",
  "const C = f.constructor; C('return 1')",
  "f.constructor.call(null, 'return 1')",
  ...[
    "unlisted-package",
    "node:vm",
    "node:cluster",
    "node:net",
    "node:http",
    "undici",
    "tsx",
  ].map((name) => `import '${name}'`),
])("refuses a unit dependency: %s", (source) => {
  const file = join(folder, "probe.test.ts");
  writeFileSync(file, source);
  expect(() => {
    assertUnitImports([file]);
  }).toThrow("Not a unit dependency");
});
it.each(["mts", "cts"])("refuses a .d.%s resolution", (extension) => {
  const file = join(folder, "module.test.ts");
  const runtime = extension === "mts" ? "mjs" : "cjs";
  writeFileSync(file, `import './module.${runtime}'`);
  writeFileSync(join(folder, `module.d.${extension}`), "export {};");
  writeFileSync(join(folder, `module.${runtime}`), "import 'pg'");
  expect(() => {
    assertUnitImports([file]);
  }).toThrow("Not a unit dependency");
});
it("admits the registered unit files", () => {
  expect(UNIT).toHaveLength(47);
  expect(() => {
    assertUnitImports(UNIT);
  }).not.toThrow();
});
it("admits a parenthesized Vitest receiver without exposing it", () => {
  const file = join(folder, "parentheses.test.ts");
  writeFileSync(file, "import { vi } from 'vitest'; ((vi)).fn()");
  expect(() => {
    assertUnitImports([file]);
  }).not.toThrow();
});
it.each(["import", "export"])(
  "erases %s type without erasing value imports",
  (syntax) => {
    const file = join(folder, "type-only.test.ts");
    const fetcher = relative(folder, resolve("src/http/guarded-fetch.js"));
    writeFileSync(file, `${syntax} type { guardedFetch } from '${fetcher}'`);
    expect(() => {
      assertUnitImports([file]);
    }).not.toThrow();
    writeFileSync(file, `${syntax} { guardedFetch } from '${fetcher}'`);
    expect(() => {
      assertUnitImports([file]);
    }).toThrow("Not a unit dependency");
  },
);
it.each([false, true])(
  "refuses declaration resolution with runtime: %s",
  (runtime) => {
    const file = join(folder, "declaration.test.ts");
    writeFileSync(file, "import './declaration.js'");
    writeFileSync(join(folder, "declaration.d.ts"), "export {};");
    if (runtime) writeFileSync(join(folder, "declaration.js"), "import 'pg'");
    expect(() => {
      assertUnitImports([file]);
    }).toThrow("Not a unit dependency");
  },
);
it("follows TypeScript source when a JavaScript import has declarations too", () => {
  const file = join(folder, "shadow.test.ts");
  writeFileSync(file, "import './shadow.js'");
  writeFileSync(join(folder, "shadow.js"), "export {};");
  writeFileSync(join(folder, "shadow.d.ts"), "export {};");
  writeFileSync(join(folder, "shadow.ts"), "import 'pg'");
  expect(() => {
    assertUnitImports([file]);
  }).toThrow("Not a unit dependency");
});
it("follows local re-exports and cycles before admitting a unit file", () => {
  const file = join(folder, "probe.test.ts");
  const check = () => {
    assertUnitImports([file]);
  };
  writeFileSync(file, "export * from './helper.js'");
  writeFileSync(join(folder, "helper.ts"), "import './probe.test.js'");
  expect(check).not.toThrow();
  writeFileSync(join(folder, "helper.ts"), "import 'pg'");
  expect(check).toThrow("Not a unit dependency");
});
