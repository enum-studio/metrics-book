import { hkdfSync } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import vectors from "../../../../stack/tests/fixtures/sync_masking_vectors.json" with { type: "json" };
import {
  canonicalValue,
  floorToStep,
  maskCell,
  maskedQueryColumn,
  maskingKey,
  strictest,
  tagPolicy,
  type Mask,
  type TagPolicy,
} from "./masking.js";

const key = maskingKey("0f".repeat(32));
const other = maskingKey("1e".repeat(32));
const policy = (mask: Mask, roundStep?: bigint): TagPolicy => ({
  tag: "pii",
  description: "Identifies a person.",
  mask,
  aggregates: "count_only",
  ...(roundStep !== undefined && { roundStep }),
});

describe("each mask", () => {
  it("writes a keyed sha256 as h_ and 16 hex characters", () => {
    const masked = maskCell("ana@example.com", policy("sha256"), "text", key);
    expect(masked).toMatch(/^h_[0-9a-f]{16}$/);
    expect(masked).not.toContain("ana");
  });
  it("writes sha256_number as a whole number from 1 to 999,999,999,999,999", () => {
    let wide = 0;
    for (let index = 0; index < 2000; index++) {
      const masked = maskCell(
        String(index),
        policy("sha256_number"),
        "number",
        key,
      );
      expect(masked).toMatch(/^[1-9]\d{0,14}$/);
      const value = Number(masked);
      expect(Number.isSafeInteger(value)).toBe(true);
      expect(value).toBeGreaterThanOrEqual(1);
      expect(value).toBeLessThanOrEqual(999_999_999_999_999);
      if (value > 999_999_999) wide++;
    }
    // Fifteen digits, so collisions start near 45 million values, not 37,000.
    expect(wide).toBeGreaterThan(1990);
  });
  it("floors round to the step and keeps a decimal's scale without floats", () => {
    const step = policy("round", 10_000n);
    expect(maskCell("52340", step, "number", key)).toBe("50000");
    expect(maskCell("52340.75", step, "number", key)).toBe("50000.00");
    expect(maskCell("-5.5", policy("round", 10n), "number", key)).toBe("-10.0");
    // 2^53 + 1 is not a double: a float conversion would lose the 1.
    expect(
      maskCell(
        "9007199254740993.123456789",
        policy("round", 1n),
        "number",
        key,
      ),
    ).toBe("9007199254740993.000000000");
    expect(floorToStep("12345678901234567890.5", 10n)).toBe(
      "12345678901234567890.0",
    );
    expect(floorToStep("0.004", 1n)).toBe("0.000");
    expect(floorToStep("-0.004", 1n)).toBe("-1.000");
    expect(floorToStep("1e5", 10n)).toBeNull();
    expect(maskCell("north", step, "text", key)).toBeNull();
  });
  it("answers null, the constant, the last four characters and the year", () => {
    expect(maskCell("ana", policy("null"), "text", key)).toBeNull();
    expect(maskCell("ana", policy("constant"), "text", key)).toBe("(masked)");
    expect(maskCell("4111111111111111", policy("last4"), "text", key)).toBe(
      "…1111",
    );
    // A combining accent and a joined emoji each count as one character.
    const family = "\u{1F469}\u200D\u{1F467}";
    expect(maskCell(`abcde\u0301${family}`, policy("last4"), "text", key)).toBe(
      `\u2026cde\u0301${family}`,
    );
    expect(maskCell("abcd", policy("last4"), "text", key)).toBe("…");
    expect(maskCell("1987-04-02", policy("year"), "date", key)).toBe("1987");
    expect(maskCell("1987-04-02T00:00:00Z", policy("year"), "date", key)).toBe(
      "1987",
    );
    expect(
      maskCell("2026-11-28T23:59:59+01:00", policy("year"), "datetime", key),
    ).toBe("2026");
    expect(maskCell("1987", policy("year"), "number", key)).toBeNull();
  });
  it("takes a timestamp's year in UTC, and keeps a year key the checker proved", () => {
    expect(
      maskCell("2023-12-31T23:30:00-02:00", policy("year"), "datetime", key),
    ).toBe("2024");
    expect(
      maskCell("2024-01-01T00:30:00+01:00", policy("year"), "datetime", key),
    ).toBe("2023");
    expect(maskCell("2024", policy("year"), "number", key, true)).toBe("2024");
    expect(maskCell("2024", policy("year"), "number", key)).toBeNull();
    expect(maskCell("20240", policy("year"), "number", key, true)).toBeNull();
    expect(
      maskCell("2024-01-01 00:00:00.000000", policy("year"), "text", key, true),
    ).toBe("2024");
    expect(
      maskCell("2024-01-01 00:00:00.000000", policy("year"), "text", key),
    ).toBeNull();
  });
  it("keeps null as null under every mask", () => {
    for (const mask of [
      "sha256",
      "sha256_number",
      "round",
      "null",
      "constant",
      "last4",
      "year",
    ] as const)
      expect(maskCell(null, policy(mask, 10n), "text", key)).toBeNull();
  });
  it("never masks a denied field: it is refused before rows exist", () => {
    expect(() => maskCell("x", policy("deny"), "text", key)).toThrow();
  });
});

describe("keyed hashes", () => {
  it("give an equal input the same value in every call", () => {
    for (const mask of ["sha256", "sha256_number"] as const)
      expect(maskCell("ana@example.com", policy(mask), "text", key)).toBe(
        maskCell("ana@example.com", policy(mask), "text", key),
      );
  });
  it("give a different value under a different key", () => {
    for (const mask of ["sha256", "sha256_number"] as const)
      expect(maskCell("ana@example.com", policy(mask), "text", key)).not.toBe(
        maskCell("ana@example.com", policy(mask), "text", other),
      );
  });
  it("refuse without the key rather than fall back to an unkeyed hash", () => {
    for (const mask of ["sha256", "sha256_number"] as const) {
      expect(() => maskCell("ana", policy(mask), "text", undefined)).toThrow();
      expect(() =>
        maskCell("ana", policy(mask), "text", Buffer.alloc(0)),
      ).toThrow();
    }
    expect(maskCell("ana", policy("constant"), "text", undefined)).toBe(
      "(masked)",
    );
  });
  it("derive the key through HKDF, never the secret itself", () => {
    expect(maskingKey("0f".repeat(32))).toEqual(key);
    expect(key.toString("hex")).not.toContain("0f0f0f0f");
    expect(key).toHaveLength(32);
  });
  it("hash a timestamp by its UTC instant, however its offset is written", () => {
    const sha = policy("sha256");
    const at = (cell: string) => maskCell(cell, sha, "datetime", key);
    expect(at("2024-01-01T00:00:00Z")).toBe(at("2024-01-01T00:00:00+00:00"));
    expect(at("2024-01-01T00:00:00Z")).toBe(at("2024-01-01 02:00:00+02:00"));
    expect(at("2024-01-01T00:00:00Z")).toBe(at("2024-01-01T00:00:00.000Z"));
    expect(at("2024-01-01T00:00:00Z")).toBe(at("2024-01-01T00:00:00"));
    expect(at("2024-01-01T00:00:00.000001Z")).not.toBe(
      at("2024-01-01T00:00:00Z"),
    );
    expect(canonicalValue("2023-12-31T22:00:00.250-02:00", "datetime")).toBe(
      "2024-01-01T00:00:00.25Z",
    );
  });
  it("pin one canonical string per type", () => {
    expect(canonicalValue("1", "number")).toBe("1");
    expect(canonicalValue("1.0", "number")).toBe("1");
    expect(canonicalValue("01.00", "number")).toBe("1");
    expect(canonicalValue("-0.0", "number")).toBe("0");
    expect(canonicalValue("-1.50", "number")).toBe("-1.5");
    expect(canonicalValue("1", "text")).toBe("1");
    expect(canonicalValue("1.0", "text")).toBe("1.0");
    expect(canonicalValue("2026-01-02T00:00:00Z", "date")).toBe("2026-01-02");
    expect(canonicalValue(true, "truefalse")).toBe("true");
    const hash = (cell: string, type: "number" | "text") =>
      maskCell(cell, policy("sha256"), type, key);
    expect(hash("1", "number")).toBe(hash("1.0", "number"));
    expect(hash("1", "number")).toBe(hash("1", "text"));
    expect(hash("1.0", "text")).not.toBe(hash("1", "text"));
  });
});

describe("policies", () => {
  it("read an unknown mask or aggregates value as deny", () => {
    expect(tagPolicy("pii", null, { mask: "hash" })).toMatchObject({
      mask: "deny",
      aggregates: "deny",
    });
    expect(
      tagPolicy("pii", null, { mask: "sha256", aggregates: "masked" }),
    ).toMatchObject({ mask: "sha256", aggregates: "deny" });
    expect(tagPolicy("pii", null, null)).toMatchObject({ mask: "deny" });
  });
  it("need a whole round_step above 0 for round", () => {
    expect(
      tagPolicy("salary", null, {
        mask: "round",
        round_step: 10000,
        aggregates: "allowed",
      }),
    ).toMatchObject({ mask: "round", roundStep: 10000n });
    for (const step of [0, -5, 2.5, "10.5", undefined])
      expect(
        tagPolicy("salary", null, { mask: "round", round_step: step }).mask,
      ).toBe("deny");
  });
  it("make a deny mask deny every aggregate", () => {
    expect(
      tagPolicy("pii", null, { mask: "deny", aggregates: "allowed" })
        .aggregates,
    ).toBe("deny");
  });
  it("apply the strictest of several masks", () => {
    expect(
      strictest([policy("round", 10n), policy("sha256"), policy("last4")]).mask,
    ).toBe("sha256");
    expect(strictest([policy("sha256"), policy("null")]).mask).toBe("null");
  });
});

describe("masked column types", () => {
  const column = {
    name: "email",
    fieldName: "email",
    label: "Email",
    adhoc: false,
    isMeasure: false,
    semantic_type: "date" as const,
    date_grain: "day" as const,
    transform: { kind: "date_trunc", grain: "month" } as const,
  };
  it.each([
    "year",
    "round",
    "sha256_number",
    "sha256",
    "last4",
    "constant",
    "null",
  ] as const)("name no date grain under %s", (mask) => {
    const masked = maskedQueryColumn(column, mask);
    expect(masked).not.toHaveProperty("date_grain");
    expect(masked).not.toHaveProperty("transform");
    expect(column).toHaveProperty("transform");
  });
  it("declare numeric for sha256_number and round, integer for year, text otherwise", () => {
    expect(maskedQueryColumn(column, "year")).toMatchObject({
      semantic_type: "number",
      arrow_type: { type: "int" },
    });
    expect(maskedQueryColumn(column, "year")).not.toHaveProperty("date_grain");
    expect(
      maskedQueryColumn({ ...column, semantic_type: "number" }, "round")
        .semantic_type,
    ).toBe("number");
    expect(maskedQueryColumn(column, "sha256_number").semantic_type).toBe(
      "number",
    );
    for (const mask of ["sha256", "last4", "constant", "null"] as const)
      expect(maskedQueryColumn(column, mask).semantic_type).toBe("text");
  });
});

// One vector file for both languages: the sync sender in jobs
// (stack/runner/src/metrics_book_runner/sync_masking.py) reads it too, so a
// synced value is masked exactly as a query answer is, given the same key.
describe("shared sync masking vectors", () => {
  // A zone ahead of UTC: a naive timestamp read in local time would land on
  // another calendar day, so a vector catches it on any host.
  const zone = process.env.TZ;
  beforeAll(() => {
    process.env.TZ = "Pacific/Kiritimati";
  });
  afterAll(() => {
    if (zone === undefined) delete process.env.TZ;
    else process.env.TZ = zone;
  });
  const syncKey = Buffer.from(
    hkdfSync(
      "sha256",
      Buffer.from(vectors.secret, "utf8"),
      Buffer.alloc(0),
      vectors.label,
      32,
    ),
  );

  it("derives the sync key with the sync's own label", () => {
    expect(vectors.label).toBe("metrics-book sync masking");
    expect(syncKey.toString("hex")).toBe(vectors.key_hex);
  });

  it.each(vectors.vectors)(
    "$mask $round_step over $type $cell",
    ({ mask, round_step, type, cell, expected }) => {
      const tag = tagPolicy("t", null, {
        mask,
        aggregates: "deny",
        ...(round_step !== null && { round_step }),
      });
      const semantic = type === "boolean" ? "truefalse" : type;
      expect(
        maskCell(
          cell,
          tag,
          semantic as Parameters<typeof maskCell>[2],
          syncKey,
        ),
      ).toBe(expected);
    },
  );
});
