import { expect, it } from "vitest";
import cases from "../../../cli/src/metrics_book/secrets/screen_hint_cases.json" with { type: "json" };
import { changeMark, screenHint } from "./screen-hint.js";

// apps/cli/tests/secrets/screen_hint_security_test.py runs the same cases.
it("gives the hints the shared cases expect", () => {
  const found = cases.hints.map((each) => ({
    ...each,
    hint: screenHint(each.name, each.value.join(""), each.last4),
  }));
  expect(found).toEqual(cases.hints);
});

it("gives the change marks the shared cases expect", () => {
  const found = cases.marks.map((each) => ({
    ...each,
    mark: changeMark(each.key.join(""), each.name, each.value.join("")),
  }));
  expect(found).toEqual(cases.marks);
});
