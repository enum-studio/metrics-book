import { expect, it, vi } from "vitest";
import { previewParameters, previewReferenceDate } from "./preview-parameters";

it("takes exactly one report path and one explicit theme", () => {
  expect(previewParameters("?path=executive%2Fflash.html&theme=dark")).toEqual({
    path: "executive/flash.html",
    theme: "dark",
  });
  for (const search of [
    "",
    "?path=x.html&theme=system",
    "?path=../x.html&theme=light",
    "?path=/x.html&theme=light",
    "?path=x.html&theme=light&theme=dark",
    "?path=x.html&theme=light&token=x",
    "?path=x%5Cy.html&theme=light",
    "?path=x%00.html&theme=light",
  ]) {
    expect(() => previewParameters(search), search).toThrow();
  }
});

it("accepts page export filters and format without widening report parameters", () => {
  const search = new URLSearchParams({
    path: "sales/partner-1",
    theme: "light",
    export: "pdf",
    filters: JSON.stringify({ period: "last_month", country: ["DK"] }),
  }).toString();
  expect(previewParameters(search, "page")).toEqual({
    path: "sales/partner-1",
    theme: "light",
    exportFormat: "pdf",
    filters: { period: "last_month", country: ["DK"] },
  });
  expect(() => previewParameters(search)).toThrow();
  for (const suffix of [
    "export=markdown",
    "filters=null",
    "filters=%5B%5D",
    "filters=%7B%22x%22%3A1%7D",
    "export=pdf&export=pptx",
    "token=secret",
  ]) {
    expect(() =>
      previewParameters(`path=sales&theme=light&${suffix}`, "page"),
    ).toThrow();
  }
});

it("takes a picture's one block, and a block only with a picture", () => {
  expect(
    previewParameters(
      "path=sales&theme=dark&export=png&filters=%7B%7D&block=0.1&width=560",
      "page",
    ),
  ).toEqual({
    path: "sales",
    theme: "dark",
    exportFormat: "png",
    filters: {},
    block: "0.1",
    width: 560,
  });
  for (const width of [160, 2000])
    expect(
      previewParameters(
        `path=sales&theme=light&export=png&block=0.1&width=${String(width)}`,
        "page",
      ).width,
    ).toBe(width);
  for (const suffix of [
    "export=png",
    "export=png&block=0.1",
    "export=png&width=560",
    "export=pdf&width=560",
    "export=pdf&block=0.1&width=560",
    "block=0.1&width=560",
    "export=png&block=1&width=560",
    "export=png&block=0.01&width=560",
    "export=png&block=0.1&block=0.2&width=560",
    'export=png&block=0.1"]&width=560',
    "export=png&block=0.1&width=159",
    "export=png&block=0.1&width=2001",
    "export=png&block=0.1&width=1e3",
    "export=png&block=0.1&width=560&width=561",
  ])
    expect(() =>
      previewParameters(`path=sales&theme=light&${suffix}`, "page"),
    ).toThrow();
  expect(() =>
    previewParameters("path=a.html&theme=light&export=png&block=0.1&width=560"),
  ).toThrow();
});

it.each(["pdf", "pptx", "png"] as const)(
  "uses the queued UTC day for %s filters after midnight",
  (format) => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-11-25T00:00:01Z"));
      expect(previewReferenceDate(format, "2026-11-24")).toBe("2026-11-24");
      expect(() => previewReferenceDate(format, undefined)).toThrow(
        "Export reference date missing",
      );
      expect(previewReferenceDate(undefined, undefined)).toBe("2026-11-25");
    } finally {
      vi.useRealTimers();
    }
  },
);
