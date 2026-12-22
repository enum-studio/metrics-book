import { expect, it } from "vitest";
import { photoBytes } from "./photo";

it("reads a small image's bytes and nothing else", () => {
  const bytes = photoBytes("data:image/webp;base64,UklGRg==");
  expect(bytes?.type).toBe("image/webp");
  expect(bytes?.size).toBe(4);
  for (const refused of [
    "",
    "https://example.com/a.webp",
    "data:image/svg+xml;base64,PHN2Zz4=",
    "data:text/html;base64,PGI+",
    "data:image/png;base64,not base64",
    `data:image/png;base64,${"A".repeat(200_001)}`,
  ])
    expect(photoBytes(refused)).toBeNull();
});
