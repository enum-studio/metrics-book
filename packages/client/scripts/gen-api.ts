import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import openapiTS, { astToString, COMMENT_HEADER } from "openapi-typescript";
import warehouseResources from "../../../stack/runner/src/metrics_book_runner/warehouses/resource_metadata.json" with { type: "json" };

const source = new URL("../../../apps/api/openapi.json", import.meta.url);
const output = fileURLToPath(new URL("../src/schema.d.ts", import.meta.url));
const providerSchema = "#/components/schemas/WarehouseResourceProvider";

let foundProvider = false;
const definitions = await openapiTS(source, {
  // The published package stands alone, so the providers stay the literal
  // union openapi-typescript writes for the enum. The enum must still equal
  // the runner's descriptor, which the api checks its answers against.
  transform(schema, { path }) {
    if (path !== providerSchema) return undefined;
    assert.equal(schema.type, "string");
    assert.deepEqual(schema.enum, Object.keys(warehouseResources.warehouses));
    foundProvider = true;
    return undefined;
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
