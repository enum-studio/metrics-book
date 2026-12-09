import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { z } from "zod";
import { fillTemplate, LINK_KINDS, templateProblem } from "./ui-core.js";

// The same file apps/cli/tests/pages/test_shell_ui.py reads: one definition
// of a valid template, judged alike by mb check, the api, the web and the lane.
const { cases } = z
  .object({
    cases: z.array(
      z.object({
        kind: z.enum(
          Object.keys(LINK_KINDS) as [
            keyof typeof LINK_KINDS,
            ...(keyof typeof LINK_KINDS)[],
          ],
        ),
        template: z.string(),
        problem: z.enum(["link_not_https", "link_placeholder"]).nullable(),
      }),
    ),
  })
  .parse(
    JSON.parse(
      readFileSync(
        new URL(
          "../../../cli/tests/pages/link_templates.json",
          import.meta.url,
        ),
        "utf8",
      ),
    ),
  );

it.each(cases)("judges $template as mb check does", (each) => {
  expect(templateProblem(each.kind, each.template)).toBe(each.problem);
  const key = Object.fromEntries(
    LINK_KINDS[each.kind].placeholders.map((name) => [name, "x"]),
  );
  expect(fillTemplate(each.kind, each.template, key) === null).toBe(
    each.problem !== null,
  );
});

it("encodes each value as a segment and {path} segment by segment", () => {
  expect(
    fillTemplate("report", "https://portal.example.com/r/{path}", {
      path: "sales/weekly ø/..",
    }),
  ).toBe("https://portal.example.com/r/sales/weekly%20%C3%B8/%2E%2E");
  expect(
    fillTemplate("metric", "https://bi.example.com/m/{dataset}/{name}", {
      dataset: "a/b",
      name: "?#",
    }),
  ).toBe("https://bi.example.com/m/a%2Fb/%3F%23");
  // A key without a value for a placeholder yields no link.
  expect(
    fillTemplate("metric", "https://bi.example.com/m/{dataset}/{name}", {
      dataset: "shop",
    }),
  ).toBeNull();
});
