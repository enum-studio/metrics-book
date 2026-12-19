import { describe, expect, it } from "vitest";
import { refuseLongAddress, RENDER_ADDRESS } from "./page-export-address.js";
import { ServiceError } from "./service-error.js";

const refusal = (filters: Record<string, string | string[]>) => {
  try {
    refuseLongAddress({
      path: "sales/overview",
      theme: "light",
      export: "pdf",
      filters,
    });
    return undefined;
  } catch (error) {
    if (!(error instanceof ServiceError)) throw error;
    return error;
  }
};
/** The address without the values, which the characters of one value add to. */
const bare =
  "/page-preview?path=sales%2Foverview&theme=light&export=pdf&filters=%7B%22channel%22%3A%22%22%7D"
    .length;

describe("the address a file is drawn at", () => {
  it("takes filters up to the last character, and refuses one more", () => {
    const room = RENDER_ADDRESS - bare;
    expect(refusal({ channel: "x".repeat(room) })).toBeUndefined();
    const refused = refusal({ channel: "x".repeat(room + 1) });
    expect(refused).toMatchObject({
      status: 400,
      code: "pages.filters_too_long",
      message: "The filters are too long for a PDF or PowerPoint.",
      field: "filters",
      value: RENDER_ADDRESS + 1,
    });
  });

  it("counts a character as the address writes it", () => {
    const room = RENDER_ADDRESS - bare;
    // Each is three characters there, and a space is one.
    for (const wide of ["'", "(", "*", "/"])
      expect(
        refusal({ channel: wide.repeat(Math.floor(room / 3) + 1) })?.value,
      ).toBe(bare + 3 * (Math.floor(room / 3) + 1));
    expect(refusal({ channel: " ".repeat(room) })).toBeUndefined();
  });

  it("says how to open every row where open rows make it too long", () => {
    const keys = Array.from(
      { length: 100 },
      (_, at) => `Customer ${String(at)}`,
    );
    expect(refusal({ "table.0.1.openall": "1" })).toBeUndefined();
    const refused = refusal({ "table.0.1.open": keys });
    expect(refused?.message).toBe(
      "The filters and open rows are too long for a PDF or PowerPoint.",
    );
    expect(refused?.suggestion).toContain("openall");
  });
});
