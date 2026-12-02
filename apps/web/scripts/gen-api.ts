import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import openapiTS, { astToString, COMMENT_HEADER } from "openapi-typescript";
import ts from "typescript";
import warehouseResources from "../../../stack/runner/src/metrics_book_runner/warehouses/resource_metadata.json" with { type: "json" };

const source = new URL("../../api/openapi.json", import.meta.url);
const output = fileURLToPath(
  new URL("../src/api/schema.d.ts", import.meta.url),
);
const providerSchema = "#/components/schemas/WarehouseResourceProvider";
const type = ts.createSourceFile(
  "warehouse-provider.d.ts",
  "type WarehouseProvider = keyof typeof warehouseProviderMetadata.warehouses;",
  ts.ScriptTarget.Latest,
).statements[0];
assert(type && ts.isTypeAliasDeclaration(type));

let foundProvider = false;
const definitions = await openapiTS(source, {
  inject:
    'import type warehouseProviderMetadata from "../../../../stack/runner/src/metrics_book_runner/warehouses/resource_metadata.json";',
  transform(schema, { path }) {
    if (path !== providerSchema) return;
    assert.equal(schema.type, "string");
    assert.deepEqual(schema.enum, Object.keys(warehouseResources.warehouses));
    foundProvider = true;
    return type.type;
  },
});
assert(foundProvider, "OpenAPI lacks the warehouse resource provider schema");

const generated = execFileSync("prettier", ["--stdin-filepath", output], {
  encoding: "utf8",
  input: COMMENT_HEADER + astToString(definitions),
});
if (process.argv.includes("--check")) {
  assert.equal(readFileSync(output, "utf8"), generated, "Run pnpm gen:api");
} else {
  writeFileSync(output, generated);
}
