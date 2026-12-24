import { describe, expect, it } from "vitest";
import { bannerOf, NONE, PART, sentenceOf } from "./words.js";

describe("the sentences of an answer", () => {
  it("name what is missing from governed names", () => {
    expect(
      sentenceOf({
        code: "not_split_by",
        metric: "Customer acquisition cost",
        field: "Channel",
      }),
    ).toBe("Customer acquisition cost is not split by Channel.");
    expect(sentenceOf({ code: "not_narrowed", typed: "Germany" })).toBe(
      "Not narrowed to Germany.",
    );
  });

  it("say when a trend is drawn as a table", () => {
    expect(sentenceOf({ code: "not_over_time" })).toBe(
      "Shown as a table for the whole period, not over time.",
    );
  });

  it("show a banner only where something is missing", () => {
    expect(bannerOf({ outcome: "made", gaps: [] })).toBeNull();
    expect(
      bannerOf({
        outcome: "made",
        gaps: [{ code: "no_forecast" }, { code: "no_forecast" }],
      }),
    ).toEqual({ heading: PART, lines: ["There is no forecast."] });
  });

  it("say there is no answer once", () => {
    expect(
      bannerOf({ outcome: "none", gaps: [{ code: "something_else" }] }),
    ).toEqual({ heading: NONE, lines: [] });
  });

  it("says that none of it is measured where nothing is shown", () => {
    const gaps = [{ code: "not_measured" as const }];
    expect(bannerOf({ outcome: "none", gaps })?.lines).toEqual([
      "What you asked for is not measured.",
    ]);
    expect(bannerOf({ outcome: "made", gaps })?.lines).toEqual([
      "Part of what you asked for is not measured.",
    ]);
  });
});
