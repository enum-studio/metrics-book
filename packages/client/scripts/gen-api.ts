import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import openapiTS, { astToString, COMMENT_HEADER } from "openapi-typescript";
import ts from "typescript";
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

/**
 * openapi-typescript writes a schema that refers to itself, such as a JSON
 * value, as a member of `components` whose type indexes `components` again.
 * Where that type is a union, tsc reports TS2502 in a consumer that checks
 * libraries. Each such schema becomes a recursive type alias of its own name, which tsc accepts,
 * and its member of `components` refers to the alias.
 */
function aliasSelfReferences(text: string): string {
  const file = ts.createSourceFile("schema.d.ts", text, ts.ScriptTarget.Latest);
  const components = file.statements.find(
    (node): node is ts.InterfaceDeclaration =>
      ts.isInterfaceDeclaration(node) && node.name.text === "components",
  );
  const schemas = components?.members.find(
    (member): member is ts.PropertySignature =>
      ts.isPropertySignature(member) && member.name.getText(file) === "schemas",
  );
  assert(schemas?.type && ts.isTypeLiteralNode(schemas.type));
  const declared = new Set(
    file.statements.flatMap((node) =>
      "name" in node && node.name && ts.isIdentifier(node.name as ts.Node)
        ? [(node.name as ts.Identifier).text]
        : [],
    ),
  );
  const edits: { start: number; end: number; text: string }[] = [];
  const aliases: string[] = [];
  for (const member of schemas.type.members) {
    if (!ts.isPropertySignature(member) || member.type === undefined) continue;
    // An object shape's members resolve lazily, so tsc accepts it as written.
    if (ts.isTypeLiteralNode(member.type)) continue;
    const name = member.name.getText(file);
    const self = `components["schemas"]["${name}"]`;
    const body = member.type.getText(file);
    if (!body.includes(self)) continue;
    assert(/^[A-Za-z_$][\w$]*$/u.test(name), `${name} is no type name`);
    assert(!declared.has(name), `${name} would shadow a declaration`);
    edits.push({
      start: member.type.getStart(file),
      end: member.type.end,
      text: name,
    });
    aliases.push(`export type ${name} = ${body.replaceAll(self, name)};`);
  }
  for (const { start, end, text: replacement } of edits.reverse())
    text = text.slice(0, start) + replacement + text.slice(end);
  return [text, ...aliases].join("\n");
}

const generated = execFileSync("prettier", ["--stdin-filepath", output], {
  encoding: "utf8",
  input: aliasSelfReferences(COMMENT_HEADER + astToString(definitions)),
});
if (process.argv.includes("--check")) {
  assert.equal(readFileSync(output, "utf8"), generated, "Run pnpm gen:api");
} else {
  writeFileSync(output, generated);
}
