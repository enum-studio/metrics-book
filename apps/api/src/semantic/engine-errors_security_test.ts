import { describe, expect, it } from "vitest";
import {
  engineDetail,
  redactEngineText,
  secretTerms,
} from "./engine-errors.js";
import { AnfraError, refusalReason } from "./engine.js";

/**
 * anfra 0.24.0's own error bodies, captured from the shared test anfra on
 * 2026-12-06 (test/anfra-fixture.ts). Only the Docker test network's address
 * is swapped for a documentation one and the worker database's hash for an
 * invented one; everything else is byte for byte what anfra answered.
 */
const CAPTURED = {
  syntax: {
    code: "query_invalid",
    status: 422,
    message:
      "compile AQL for dataset \"ecommerce_sales\": Syntax error. \nGot the end of the input\n\nExpected one of the following: \n\n',', '//', '}', /\\s/, an identifier\n",
    details: {
      valid: false,
      diagnostics: [
        {
          message:
            "Syntax error. \nGot the end of the input\n\nExpected one of the following: \n\n',', '//', '}', /\\s/, an identifier\n",
          severity: "error",
          line: 1,
          column: 40,
        },
      ],
    },
  },
  unknownField: {
    code: "query_invalid",
    status: 422,
    message:
      'compile AQL for dataset "ecommerce_sales": Model, metric, or field `no_such_metric` is not defined. ',
    details: {
      valid: false,
      diagnostics: [
        {
          message: "Model, metric, or field `no_such_metric` is not defined. ",
          severity: "error",
          line: 1,
          column: 22,
        },
      ],
    },
  },
  typecheck: {
    code: "query_invalid",
    status: 422,
    message:
      'compile AQL for dataset "ecommerce_sales": Expected `Date`, found `Text`. ',
    details: {
      valid: false,
      diagnostics: [
        {
          message: "Expected `Date`, found `Text`. ",
          severity: "error",
          line: 1,
          column: 97,
        },
      ],
    },
  },
  compileSyntax: {
    code: "query_invalid",
    status: 422,
    message:
      "compile AQL for dataset \"ecommerce_sales\": Syntax error. \n> 1 | explore { measures { number_of_orders } filters { x == } }\n    |                                                        ^\n\nExpected one of the following: \n\n'!', '(', '-', '..', '//', '@', '[', 'const', 'derive', 'dimension', 'duration(', 'explore', 'function', 'interval(', 'metric', 'not', '{', /-?[0-9]+/, /\\s/, a number, a string, an identifier, false, null, true\n",
  },
  typecheckInCondition: {
    code: "internal_server_error",
    status: 500,
    message:
      'compile AQL for dataset "ecommerce_sales": rpc aql.compile_to_sql error -32603: AQL typecheck failed',
  },
  relationship: {
    code: "internal_server_error",
    status: 500,
    message:
      'compile AQL for dataset "ecommerce_customers": rpc aql.compile_to_sql error -32603: Relationship not found. Cannot resolve relationship between selected fields ',
  },
  // anfra 0.25.0 on compiler v2, captured on 2026-12-08 with `anfra query
  // compile` on a two-model dataset; only the dataset's name is swapped.
  relationshipV2: {
    code: "query_invalid",
    status: 422,
    message:
      'compile AQL for dataset "ecommerce_customers": Relationship not found. Cannot resolve relationship between selected fields ',
  },
  invalidCondition: {
    code: "validation_failed",
    status: 422,
    message:
      "Invalid AQL condition: Syntax error. \nGot the end of the input\n\nExpected one of the following: \n\n'!', '(', '-', '..', '//', '@', '[', 'const', 'derive', 'dimension', 'duration(', 'explore', 'function', 'interval(', 'metric', 'not', '{', /-?[0-9]+/, /\\s/, a number, a string, an identifier, false, null, true\n",
    details: {
      violations: [
        {
          field: "input.conditions[0].expr",
          code: "invalid",
          message: "Invalid AQL condition: Syntax error.",
        },
      ],
    },
  },
  missingFile: {
    code: "query_failed",
    status: 422,
    message:
      'get connection: open database: database/sql/driver: could not connect to database: IO Error: Cannot open file "/srv/marts/nowhere.duckdb": No such file or directory',
  },
  postgresDenied: {
    code: "query_failed",
    status: 422,
    message:
      'get connection: connect to database: failed to connect to `user=warehouse_reader database=api_0123456789abcdef0123456789abcdef_worker_1`:\n\t192.0.2.10:5432 (postgres): tls error: server refused TLS connection\n\t192.0.2.10:5432 (postgres): server error: FATAL: permission denied for database "api_0123456789abcdef0123456789abcdef_worker_1" (SQLSTATE 42501)',
  },
  unparsedStoredValue: {
    code: "query_failed",
    status: 422,
    message:
      'run query: Invalid Input Error: Could not parse string "SE" according to format specifier "%Y"\nSE\n^\nError: Expected a number',
  },
  binderTypes: {
    code: "query_failed",
    status: 422,
    message:
      'run query: Binder Error: No function matches the given name and argument types \'(BIGINT, DOUBLE)\'. You might need to add explicit type casts.\n\tCandidate functions:\n\tmultiply(BIGINT, BIGINT) -> BIGINT\n\n\nLINE 5:   SUM(multiply("fct_orders_base__orders"."order_id", 922337203685...\n              ^',
  },
  postgresAuth: {
    code: "query_failed",
    status: 422,
    message:
      'get connection: connect to database: failed to connect to `user=warehouse_reader database=zzdbnamezz`:\n\t192.0.2.10:5432 (postgres): tls error: server refused TLS connection\n\t192.0.2.10:5432 (postgres): failed SASL auth: FATAL: password authentication failed for user "warehouse_reader" (SQLSTATE 28P01)',
  },
} as const;

const NO_SECRETS: readonly string[] = [];
const context = (sent = "", withheld: string[] = [], dataSource = false) => ({
  sent,
  withheld,
  dataSource,
});
const detailOf = (
  body: Record<string, unknown>,
  sent = "",
  withheld: string[] = [],
) =>
  engineDetail(
    body,
    context(sent, withheld, body.code === "query_failed"),
    NO_SECRETS,
  );

describe("what a caller reads of anfra's refusal", () => {
  it("keeps every compile and typecheck error whole", () => {
    for (const body of [
      CAPTURED.syntax,
      CAPTURED.unknownField,
      CAPTURED.typecheck,
      CAPTURED.compileSyntax,
      CAPTURED.typecheckInCondition,
      CAPTURED.relationship,
    ]) {
      const detail = detailOf(body);
      expect(detail?.message).toBe(body.message.trim());
      expect(detail?.code).toBe(body.code);
    }
    expect(detailOf(CAPTURED.typecheck)?.diagnostics).toEqual([
      {
        message: "Expected `Date`, found `Text`.",
        severity: "error",
        line: 1,
        column: 97,
      },
    ]);
  });

  it("names the input a validation error refused", () => {
    expect(detailOf(CAPTURED.invalidCondition)?.violations).toEqual([
      {
        field: "input.conditions[0].expr",
        message: "Invalid AQL condition: Syntax error.",
      },
    ]);
  });

  it("redacts a data file's path and keeps what went wrong", () => {
    expect(detailOf(CAPTURED.missingFile)?.message).toBe(
      'get connection: open database: database/sql/driver: could not connect to database: IO Error: Cannot open file "[path]": No such file or directory',
    );
  });

  it("redacts the database user, database name, address, port and host", () => {
    const denied = detailOf(CAPTURED.postgresDenied)?.message ?? "";
    expect(denied).toBe(
      'get connection: connect to database: failed to connect to `user=[redacted] database=[redacted]`:\n\t[address]: tls error: server refused TLS connection\n\t[address]: server error: FATAL: permission denied for database "[redacted]" (SQLSTATE 42501)',
    );
    const auth = detailOf(CAPTURED.postgresAuth)?.message ?? "";
    expect(auth).toContain(
      'password authentication failed for user "[redacted]" (SQLSTATE 28P01)',
    );
    for (const text of [denied, auth]) {
      expect(text).not.toMatch(/warehouse_reader|192\.0\.2|5432|postgres\)/u);
      expect(text).not.toMatch(/api_0123|zzdbnamezz/u);
    }
  });

  it("redacts connection strings, IPv6, host:port and absolute paths", () => {
    const out = redactEngineText(
      "dial postgres://reader:pw@db.internal.example:5432/marts failed; tried [2001:db8::5]:5432, 2001:db8::1, warehouse.example.com:6543; read /var/lib/mb/marts/current/orders.parquet and C:\\data\\marts\\x.duckdb; port 5432 refused",
      context(),
      NO_SECRETS,
    );
    expect(out).not.toMatch(
      /reader|db\.internal|2001:db8|warehouse\.example|\/var\/lib|C:\\data|5432|6543/u,
    );
  });

  it("redacts each secret value and name the process holds", () => {
    const secrets = secretTerms({
      SHOPIFY_ACCESS_TOKEN: "shpat_example_value_123",
      WAREHOUSE_PASSWORD: "correct-horse-battery",
      PATH: "/usr/bin",
    });
    expect(secrets).toContain("correct-horse-battery");
    expect(secrets).not.toContain("/usr/bin");
    const out = redactEngineText(
      "auth failed with correct-horse-battery for SHOPIFY_ACCESS_TOKEN=shpat_example_value_123",
      context(),
      secrets,
    );
    expect(out).not.toMatch(/correct-horse|shpat_|SHOPIFY_ACCESS_TOKEN/u);
  });

  it("never shows a row-rule value the caller did not send", () => {
    // A row rule joins the caller's filters as input anfra compiles; an echo
    // of the compiled AQL or SQL would quote its value.
    const sent = JSON.stringify({
      query: "explore { measures { number_of_orders } }",
      input: {
        filters: [{ field: "orders.country", operator: "is", values: ["DK"] }],
      },
    });
    const out = redactEngineText(
      "compile AQL: Syntax error.\n> 1 | explore { filters { orders.country is 'DK' and orders.store_id == 42 } }",
      context(sent, ["DK", "42"]),
      NO_SECRETS,
    );
    expect(out).not.toMatch(/DK|\b42\b/u);
    expect(out).toContain("[withheld]");
  });

  it("withholds a row-rule value in AQL's backslash-escaped form", () => {
    // Security review, 6 December 2026: aqlLiteral writes O'Brien Ltd as
    // 'O\'Brien Ltd', which no other withheld form matched. A value it writes
    // no literal for is withheld in that form too.
    for (const end of [" Ltd", "\u2028Ltd", "\u0007Ltd", "$Ltd"]) {
      const out = redactEngineText(
        `compile AQL: Syntax error.\n> 1 | explore { filters { c.name == 'O\\'Brien${end}' } }`,
        context("{}", [`O'Brien${end}`]),
        NO_SECRETS,
      );
      expect(out).not.toContain("Brien");
      expect(out).toContain("[withheld]");
    }
  });

  it("finishes an open quoted value before reading a context line", () => {
    // Security review, 6 December 2026: the CONTEXT_LINE check ran before the
    // pending quote, so the rest of a value on a LINE-shaped line was kept.
    const out = redactEngineText(
      'ERROR: invalid input syntax for type integer: "x\nLINE 1: Alice Secret',
      context("{}", [], true),
      NO_SECRETS,
    );
    expect(out).not.toContain("Alice");
    expect(out).not.toContain("Secret");
  });

  it("never quotes a stored value back from the data source", () => {
    // A cast over rows, masked or outside the caller's rows, can fail on one
    // of them; DuckDB and Postgres both quote the value they could not read.
    const sent = JSON.stringify({
      query: "explore { filters { x == 'mine' } }",
    });
    for (const [message, leaked] of [
      [
        "Conversion Error: Could not convert string 'jane@example.com' to INT32",
        "jane@example.com",
      ],
      [
        'ERROR: invalid input syntax for type integer: "DK" (SQLSTATE 22P02)',
        '"DK"',
      ],
      [
        'ERROR: invalid input syntax for type date: "Jane Example" (SQLSTATE 22007)',
        "Jane Example",
      ],
    ] as const) {
      const out = redactEngineText(
        message,
        context(sent, [], true),
        NO_SECRETS,
      );
      expect(out).not.toContain(leaked);
      expect(out).toContain("[value]");
    }
    // The caller's own value and a table name stay.
    expect(
      redactEngineText(
        'Conversion Error: Could not convert string \'mine\' to DATE in "marts"."orders"',
        context(sent, [], true),
        NO_SECRETS,
      ),
    ).toBe(
      'Conversion Error: Could not convert string \'mine\' to DATE in "marts"."orders"',
    );
  });

  it("never quotes a stored value DuckDB could not parse, quoted or on its own line", () => {
    // Captured from the shared test anfra: the caller's filter ran strptime
    // over a stored country code; "SE" is a row's value, not the caller's.
    const sent = JSON.stringify({
      dataset: "ecommerce_sales",
      aql: "explore { filters { sql_datetime('strptime', fct_orders_base__orders.shipping_country_code, '%Y') > @2020-01-01 } }",
    });
    const out =
      detailOf(CAPTURED.unparsedStoredValue, sent)?.message ?? "missing";
    expect(out).toBe(
      'run query: Invalid Input Error: Could not parse string "[value]" according to format specifier "%Y"\n[value]\n^\nError: Expected a number',
    );
    expect(out).not.toMatch(/\bSE\b/u);
  });

  it("never quotes a bare stored number, and keeps positions, types and codes", () => {
    const out = redactEngineText(
      'run query: Out of Range Error: Overflow in multiplication of INT64 (4611686018427387904 * 9)!\nLINE 5:   SUM(multiply("marts"."orders"."order_id", 9)) (SQLSTATE 22003)',
      context(
        JSON.stringify({ aql: "multiply(orders.order_id, 9)" }),
        [],
        true,
      ),
      NO_SECRETS,
    );
    expect(out).toBe(
      'run query: Out of Range Error: Overflow in multiplication of INT64 ([value] * 9)!\nLINE 5:   SUM(multiply("marts"."orders"."order_id", 9)) (SQLSTATE 22003)',
    );
  });

  // Security review, 6 December 2026.
  it("keeps no word the caller only wrote in a comment", () => {
    const sent = JSON.stringify({
      aql: "explore { measures { n: count(orders.id) } // Hidden(\n /* Hush. */ }",
    });
    const out = redactEngineText(
      "run query: Invalid Input Error: Hidden Hush",
      context(sent, [], true),
      NO_SECRETS,
    );
    expect(out).toBe("run query: Invalid Input Error: [value]");
  });

  it("keeps a number only as a place in the engine's own phrasing", () => {
    const sent = JSON.stringify({ aql: "explore { filters { x == 'mine' } }" });
    const redact = (message: string) =>
      redactEngineText(message, context(sent, [], true), NO_SECRETS);
    expect(
      redact("run query: Invalid Input Error: line 4711 invalid date"),
    ).toBe("run query: Invalid Input Error: line [value] invalid date");
    expect(
      redact(
        "run query: ERROR: syntax error at character 15 (SQLSTATE 42601)\nMalformed JSON at byte 0 at line 3",
      ),
    ).toBe(
      "run query: ERROR: syntax error at character 15 (SQLSTATE 42601)\nMalformed JSON at byte 0 at line 3",
    );
  });

  it("keeps type names and DuckDB's format hints", () => {
    const sent = JSON.stringify({ aql: "explore { filters { x == 'mine' } }" });
    for (const message of [
      "run query: ERROR: operator does not exist: xml = unknown (SQLSTATE 42883)",
      'run query: Conversion Error: invalid date field format: "[value]", expected format is (YYYY-MM-DD)',
      'run query: Conversion Error: invalid timestamp field format: "[value]", expected format is (YYYY-MM-DD HH:MM:SS[.US][±HH:MM| ZONE])',
    ])
      expect(
        redactEngineText(message, context(sent, [], true), NO_SECRETS),
      ).toBe(message);
  });

  it("keeps DuckDB's argument types and drops a value that only resembles one sent", () => {
    const binder = detailOf(
      CAPTURED.binderTypes,
      JSON.stringify({
        aql: "sql_number('multiply', orders.order_id, 9223372036854775807)",
      }),
    )?.message;
    expect(binder).toContain("argument types '(BIGINT, DOUBLE)'");
    // A stored "D" is not the caller's because the caller sent "DK".
    expect(
      redactEngineText(
        "Conversion Error: Could not convert string 'D' to INT32",
        context(JSON.stringify({ values: ["DK"] }), [], true),
        NO_SECRETS,
      ),
    ).toBe("Conversion Error: Could not convert string '[value]' to INT32");
  });

  it("treats every error that is not a compile refusal as from the data source", () => {
    const error = new AnfraError(
      "core.query",
      500,
      "internal_server_error",
      "req_x",
      undefined,
      undefined,
      {
        fields: {
          code: "internal_server_error",
          message:
            "Conversion Error: Could not convert string 'jane@example.com' to INT32",
        },
        sent: "{}",
      },
    );
    expect(error.detail()?.message).toBe(
      "Conversion Error: Could not convert string '[value]' to INT32",
    );
  });

  it("checks quoted values against the caller's request, not the body with row rules", () => {
    // anfra's body joins the row rule as a filter; the rule's value "DK" is
    // withheld, and any other quoted value is checked against what the
    // caller itself sent.
    const body = JSON.stringify({
      query: "explore { measures { n } }",
      input: {
        filters: [
          { field: "orders.country", operator: "is", values: ["DK", "NO"] },
        ],
      },
    });
    const error = new AnfraError(
      "core.query",
      422,
      "query_failed",
      "req_x",
      undefined,
      undefined,
      {
        fields: {
          code: "query_failed",
          message:
            "run query: Conversion Error: Could not convert string 'NO' to INT32 in WHERE country IN ('DK', 'NO') and note = 'O''Brien'",
        },
        sent: body,
      },
    ).withholding(
      ["DK", "O'Brien"],
      JSON.stringify({ aql: "explore { measures { n } }" }),
    );
    // "NO" is in anfra's body as a rule value the api did not list here; it
    // still does not reach the caller, who never sent it.
    expect(error.detail()?.message).toBe(
      // The compiled SQL's own column names are not in the caller's AQL, so
      // they read as free text too (M1, 2026-12-06).
      "run query: Conversion Error: Could not convert string '[value]' to INT32 in WHERE [value] IN ('[withheld]', '[value]') and [value] = '[withheld]'",
    );
  });

  // Real texts pinned anfra 0.24.0 answered on Postgres and DuckDB, each over
  // a stored value; the value must go and the error class, SQLSTATE and the
  // function or cast that failed must stay.
  const P =
    "explore { dimensions { c: orders.country } measures { n: count(orders.order_id) } filters {";
  it.each([
    [
      `${P} sql_date('date', orders.misc) > @2020-01-01 } }`,
      'run query: ERROR: invalid input syntax for type date: "Secret "Gala" Plan" (SQLSTATE 22007)',
      'run query: ERROR: invalid input syntax for type date: "[value]" (SQLSTATE 22007)',
    ],
    [
      `${P} sql_date('date', orders.quoty) > @2020-01-01 } }`,
      'run query: ERROR: invalid input syntax for type date: "line one\nSecretLine two" (SQLSTATE 22007)',
      'run query: ERROR: invalid input syntax for type date: "[value]\n[value]" (SQLSTATE 22007)',
    ],
    [
      `${P} sql_date('date', orders.note) > @2020-01-01 } }`,
      `run query: ERROR: invalid input syntax for type date: "O'Hidden Name" (SQLSTATE 22007)`,
      'run query: ERROR: invalid input syntax for type date: "[value]" (SQLSTATE 22007)',
    ],
    [
      `${P} sql_date('make_date', 2024, 1, orders.order_id) > @2020-01-01 } }`,
      "run query: ERROR: date field value out of range: 2024-01-1995 (SQLSTATE 22008)",
      "run query: ERROR: date field value out of range: [value] (SQLSTATE 22008)",
    ],
    [
      `${P} sql_text('error', orders.email) == 'x' } }`,
      "run query: Invalid Input Error: jane.secret@example.com",
      "run query: Invalid Input Error: [value]",
    ],
    [
      `${P} sql_text('error', orders.quoty) == 'x' } }`,
      "run query: Invalid Input Error: O'Brien x",
      "run query: Invalid Input Error: [value]",
    ],
    [
      `${P} sql_text('json_extract_string', orders.js, '$.a') == 'x' } }`,
      'run query: Invalid Input Error: Malformed JSON at byte 0 of input: invalid literal.  Input: "not json at all"',
      'run query: Invalid Input Error: Malformed JSON at byte 0 of input: invalid literal.  Input: "[value]"',
    ],
    [
      `${P} sql_datetime('strptime', orders.misc, '%Y') > @2020-01-01 } }`,
      'run query: Invalid Input Error: Could not parse string "Zoë Ünïcode" according to format specifier "%Y"\nZoë Ünïcode\n^\nError: Expected a number',
      'run query: Invalid Input Error: Could not parse string "[value]" according to format specifier "%Y"\n[value]\n^\nError: Expected a number',
    ],
    [
      `${P} sql_datetime('strptime', orders.misc, '%Y') > @2020-01-01 } }`,
      'run query: Invalid Input Error: Could not parse string "he said "hi" there" according to format specifier "%Y"\nhe said "hi" there\n^\nError: Expected a number',
      'run query: Invalid Input Error: Could not parse string "[value]" according to format specifier "%Y"\n[value]\n^\nError: Expected a number',
    ],
    [
      `${P} sql_datetime('strptime', orders.quoty, '%Y') > @2020-01-01 } }`,
      'run query: Invalid Input Error: Could not parse string "line1\nline2" according to format specifier "%Y"\nline1\nline2\n^\nError: Expected a number',
      'run query: Invalid Input Error: Could not parse string "[value]\n[value]" according to format specifier "%Y"\n[value]\n[value]\n^\nError: Expected a number',
    ],
    [
      `${P} sql_date('to_date', orders.misc, 'Month') > @2020-01-01 } }`,
      'run query: ERROR: invalid value "2024-01-01" for "Month" (SQLSTATE 22007)',
      'run query: ERROR: invalid value "[value]" for "Month" (SQLSTATE 22007)',
    ],
    [
      `${P} sql_date('date', orders.ds) > @2020-01-01 } }`,
      'run query: Conversion Error: date field value out of range: "2024-13-45" when casting from source column ds',
      'run query: Conversion Error: date field value out of range: "[value]" when casting from source column ds',
    ],
    [
      `${P} sql_text('error', sql_text('concat', 'Relationship not found. Cannot resolve relationship between selected fields ', orders.email, ' ', orders.note)) == 'x' } }`,
      "run query: Invalid Input Error: Relationship not found. Cannot resolve relationship between selected fields a@example.com 'Hidden' \"Name\" 4711",
      "run query: Invalid Input Error: [value] not [value]. Cannot [value] between [value] fields [value] '[value]' \"[value]\" [value]",
    ],
  ] as const)("keeps no stored value of %s", (aql, message, redacted) => {
    const sent = JSON.stringify({ dataset: "sales", aql });
    for (const rowScoped of [false, true]) {
      const out = redactEngineText(
        message,
        { ...context(sent, [], true), rowScoped },
        NO_SECRETS,
      );
      // Row rules echo no literal at all: '%Y' and 'Month' go too.
      expect(out).toBe(
        rowScoped
          ? redacted
              .replaceAll('"%Y"', '"[value]"')
              .replace('"Month"', '"[value]"')
          : redacted,
      );
      expect(out).not.toMatch(
        /Secret|Gala|Plan|Hidden|1995|jane|Brien|not json|Zoë|said|line1|line2|2024|SecretLine|13-45|4711/u,
      );
    }
  });

  it("echoes no guess from a list, nor any literal under row rules", () => {
    // Sending ['Alice', 'Bob', 'Hidden'] must not confirm the one a row holds.
    const aql = `${P} sql_date('date', orders.note) > @2020-01-01 and orders.note in ['Alice', 'Bob', 'Hidden'] } }`;
    const message =
      'run query: ERROR: invalid input syntax for type date: "Hidden" (SQLSTATE 22007)';
    const expected =
      'run query: ERROR: invalid input syntax for type date: "[value]" (SQLSTATE 22007)';
    const sent = JSON.stringify({ dataset: "sales", aql });
    expect(redactEngineText(message, context(sent, [], true), NO_SECRETS)).toBe(
      expected,
    );
    const filtered = JSON.stringify({
      dataset: "sales",
      aql: `${P} sql_date('date', orders.note) > @2020-01-01 } }`,
      input: {
        filters: [{ field: "orders.note", operator: "is", values: ["Hidden"] }],
      },
    });
    expect(
      redactEngineText(message, context(filtered, [], true), NO_SECRETS),
    ).toBe(expected);
    const single = JSON.stringify({
      aql: `${P} orders.note == 'Hidden' } }`,
    });
    expect(
      redactEngineText(
        message,
        { ...context(single, [], true), rowScoped: true },
        NO_SECRETS,
      ),
    ).toBe(expected);
  });

  it("classifies a refusal only by anfra's own shape, never a data source error that quotes its words", () => {
    // A stored value can hold anfra's words; classified as an unrelated
    // refusal, it would skip the stored-value redaction (H1, 2026-12-06).
    const quoted =
      'run query: ERROR: invalid input syntax for type date: "Relationship not found. Cannot resolve relationship between selected fields O\'Hidden Name" (SQLSTATE 22007)';
    for (const [status, code] of [
      [500, "internal_server_error"],
      [422, "query_failed"],
    ] as const)
      expect(refusalReason(status, code, quoted)).toBeUndefined();
    expect(
      refusalReason(
        500,
        "internal_server_error",
        `run query: Invalid Input Error: ${CAPTURED.relationship.message}`,
      ),
    ).toBeUndefined();
    expect(
      refusalReason(
        500,
        "internal_server_error",
        CAPTURED.relationship.message,
      ),
    ).toBe("relationship_not_found");
    expect(
      refusalReason(422, "query_failed", CAPTURED.relationship.message),
    ).toBeUndefined();
    // Compiler v2: the same refusal as a 422 query_invalid, classified only
    // with that code and anchored at anfra's own prefix.
    expect(
      refusalReason(422, "query_invalid", CAPTURED.relationshipV2.message),
    ).toBe("relationship_not_found");
    for (const [status, code] of [
      [422, "query_failed"],
      [500, "internal_server_error"],
      [400, "query_invalid"],
    ] as const)
      expect(
        refusalReason(status, code, CAPTURED.relationshipV2.message),
      ).toBeUndefined();
    expect(
      refusalReason(
        422,
        "query_invalid",
        `run query: Invalid Input Error: ${CAPTURED.relationshipV2.message}`,
      ),
    ).toBeUndefined();
    expect(
      refusalReason(422, "query_invalid", CAPTURED.unknownField.message),
    ).toBeUndefined();
    expect(
      refusalReason(
        500,
        "internal_server_error",
        CAPTURED.typecheckInCondition.message,
      ),
    ).toBe("compile_refused");
    const error = new AnfraError(
      "core.query",
      422,
      "query_failed",
      "req_x",
      undefined,
      refusalReason(422, "query_failed", quoted),
      { fields: { code: "query_failed", message: quoted }, sent: "{}" },
    );
    expect(error.detail()?.message).toBe(
      'run query: ERROR: invalid input syntax for type date: "[value]" (SQLSTATE 22007)',
    );
  });

  it("serializes no engine text, diagnostic or row-rule value", () => {
    const error = new AnfraError(
      "core.query",
      422,
      "query_invalid",
      "req_x",
      [{ message: "near 'QZSECRET'" }],
      undefined,
      {
        fields: {
          code: "query_invalid",
          message: "near 'QZSECRET'",
          details: { diagnostics: [{ message: "near 'QZSECRET'" }] },
        },
        sent: "{}",
      },
    ).withholding(["QZROW"]);
    const logged = [
      JSON.stringify(error),
      JSON.stringify({ cause: error }),
      JSON.stringify(Object.entries(error)),
      String(error),
      error.stack ?? "",
    ].join("\n");
    expect(logged).not.toMatch(/QZSECRET|QZROW|diagnostics/u);
    expect(Object.keys(error)).not.toContain("diagnostics");
    expect(Object.keys(error)).not.toContain("withheld");
  });

  it("carries detail on AnfraError, withheld values redacted", () => {
    const error = new AnfraError(
      "core.query",
      422,
      "query_invalid",
      "req_x",
      undefined,
      undefined,
      {
        fields: {
          ...CAPTURED.compileSyntax,
          message: "Syntax error near 'SE' in /srv/marts/x.duckdb",
        },
        sent: "{}",
      },
    ).withholding(["SE"]);
    expect(error.detail()?.message).toBe(
      "Syntax error near '[withheld]' in [path]",
    );
    // Error.message, which a log may carry, never holds anfra's message.
    expect(error.message).not.toContain("Syntax");
  });
});
