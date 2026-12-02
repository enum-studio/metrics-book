import { expect, it } from "vitest";
import { expression } from "./migration-expression.js";

it.each([false, true])(
  "matches PostgreSQL's fixed UTF8 encoding cast with parentheses=%s",
  (keepParentheses) => {
    const snapshot =
      "body_digest = encode(sha256(convert_to(jsonb_build_object('action', action, 'fields', fields)::text, 'UTF8')), 'hex')";
    const postgres =
      "body_digest = encode(sha256(convert_to(jsonb_build_object('action'::text, action, 'fields'::text, fields)::text, 'UTF8'::name)), 'hex'::text)";
    expect(expression(postgres, keepParentheses)).toBe(
      expression(snapshot, keepParentheses),
    );
  },
);

it.each([
  ["convert_to(body, encoding::name)", "convert_to(body, encoding)"],
  ["convert_to(body, 'LATIN1'::name)", "convert_to(body, 'LATIN1')"],
  ["convert_to(body, 'utf8'::name)", "convert_to(body, 'utf8')"],
  ["convert_to(body, 'UTF8'::varchar(3))", "convert_to(body, 'UTF8')"],
  ["convert_to(body::name, 'UTF8'::name)", "convert_to(body, 'UTF8')"],
  ["'UTF8'::name", "'UTF8 '::name"],
  ["'UTF8'::name", "'UTF8'::name[]"],
])("retains a meaningful difference between %s and %s", (left, right) => {
  expect(expression(left)).not.toBe(expression(right));
});

it("preserves literal case, whitespace and escaped quotes that resemble casts", () => {
  const literal = "'Keep  UTF8::name and ''UTF8''::name EXACT'";
  expect(expression(`convert_to(${literal}, 'UTF8'::name)`)).toContain(literal);
  expect(expression(`convert_to(${literal}, 'UTF8'::name)`)).toBe(
    expression(`convert_to(${literal}, 'UTF8')`),
  );
});

it.each(["interval '5 minutes'", "'5 minutes'::interval"])(
  "matches the page export expiry's exact five-minute spelling: %s",
  (interval) => {
    expect(expression(`grant_expires_at <= created_at + ${interval}`)).toBe(
      expression("grant_expires_at <= (created_at + '00:05:00'::interval)"),
    );
  },
);

it.each([
  ["'5 minutes'", "'00:05:00'"],
  ["'5 minutes'::interval", "'00:06:00'::interval"],
  ["'5 minutes'::interval", "'00:05:00'::interval::time"],
  ["'6 minutes'::interval", "'00:06:00'::interval"],
])(
  "does not equate unrelated interval expressions %s and %s",
  (left, right) => {
    expect(expression(left)).not.toBe(expression(right));
  },
);

it("preserves day-based schema intervals and quoted interval-like prose", () => {
  expect(expression("created_at + interval '7 days'")).toBe(
    "created_at+'7 days'::interval",
  );
  expect(expression("created_at + interval '90 days'")).toBe(
    "created_at+'90 days'::interval",
  );
  const prose = "'Keep ''5 minutes''::interval exactly'";
  expect(expression(prose)).toBe(prose);
});
