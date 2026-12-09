import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { z } from "zod";
import { DEFAULT_UI, LINK_KINDS, SECTIONS, uiSchema } from "./ui.js";

const schema = z
  .object({
    properties: z.object({
      ui: z.object({
        properties: z.object({
          sections: z.object({
            properties: z.object({
              off: z.object({ items: z.object({ enum: z.array(z.string()) }) }),
            }),
          }),
          links: z.object({
            propertyNames: z.object({ enum: z.array(z.string()) }),
          }),
        }),
      }),
    }),
  })
  .parse(
    JSON.parse(
      readFileSync(
        new URL(
          "../../../cli/src/metrics_book/schemas/shell.schema.json",
          import.meta.url,
        ),
        "utf8",
      ),
    ),
  ).properties.ui.properties;

it("lists the sections and link kinds the shell schema closes, in order", () => {
  expect([...SECTIONS]).toEqual(schema.sections.properties.off.items.enum);
  expect(Object.keys(LINK_KINDS)).toEqual(schema.links.propertyNames.enum);
});

it("reads the compiled block and refuses a name the schema does not close", () => {
  const full = {
    enabled: false,
    sections: { off: ["goals"] },
    links: {
      metric: "https://portal.example.com/{dataset}/{name}",
      page: null,
    },
  };
  expect(uiSchema.parse(full)).toEqual(full);
  expect(uiSchema.parse(DEFAULT_UI)).toEqual(DEFAULT_UI);
  expect(() => uiSchema.parse({ ...full, sections: { off: ["x"] } })).toThrow();
  expect(() => uiSchema.parse({ ...full, links: { x: null } })).toThrow();
});
