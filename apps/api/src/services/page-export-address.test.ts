import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  type DrawnPage,
  refuseLongAddress,
  RENDER_ADDRESS,
  renderAddress,
} from "./page-export-address.js";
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
  it("is the one the renderer opens", () => {
    // The runner's test_page_address.py holds the renderer to the same example.
    const { address, ...drawn } = JSON.parse(
      readFileSync(
        new URL("./page-export-address.example.json", import.meta.url),
        "utf8",
      ),
    ) as DrawnPage & { address: string };
    expect(renderAddress(drawn)).toBe(address);
  });

  it("names a picture's block and width last, as the renderer does", () => {
    // test_page_address.py holds page_address to the same address.
    expect(
      renderAddress({
        path: "a",
        theme: "light",
        export: "png",
        filters: {},
        block: "0.1",
        width: 560,
      }),
    ).toBe(
      "/page-preview?path=a&theme=light&export=png&filters=%7B%7D&block=0.1&width=560",
    );
  });

  it("tells a picture's reader about the picture", () => {
    try {
      refuseLongAddress({
        path: "sales/overview",
        theme: "light",
        export: "png",
        filters: { channel: "x".repeat(RENDER_ADDRESS) },
        block: "0.1",
        width: 560,
      });
      expect.unreachable();
    } catch (error) {
      expect(error).toMatchObject({
        code: "pages.filters_too_long",
        message: "The filters are too long for a picture.",
        detail: {
          suggestion: "Choose fewer filter values, or download the CSV.",
        },
      });
    }
  });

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
    expect(refused?.suggestion).toContain(
      '"Open all" (its `openall` key as 1)',
    );
    // Where every row is open already, only closing them is shorter.
    const all = refusal({
      "table.0.1.openall": "1",
      "table.0.1.closed": keys,
    });
    expect(all?.suggestion).toContain('"Close all"');
    expect(all?.suggestion).not.toContain("Open");
    // Opened one by one beside `openall`, the rows are not read at all.
    const both = refusal({ "table.0.1.openall": "1", "table.0.1.open": keys });
    expect(both?.suggestion).toBe(all?.suggestion);
    // Two tables are each said what shortens them.
    const two = refusal({
      "table.0.1.openall": "1",
      "table.0.1.closed": keys,
      "table.0.2.open": ["Footwear"],
    });
    expect(two?.suggestion).toContain('"Open all"');
    expect(two?.suggestion).toContain('"Close all"');
    expect(refusal({ channel: keys })?.suggestion).toBe(
      "Choose fewer filter values, or export Markdown.",
    );
  });
});
