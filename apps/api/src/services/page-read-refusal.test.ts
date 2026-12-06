import { expect, it } from "vitest";
import { refusalOf } from "./page-read.js";
import { ServiceError } from "./service-error.js";

// A page part's refusal carries anfra's own words as the query service
// redacted them, so an agent can fix the part's query as it would a query's.
it("keeps a part refusal's redacted engine detail", () => {
  const detail = {
    code: "query_failed",
    message: "run query: ERROR: division by zero (SQLSTATE 22012)",
  };
  expect(
    refusalOf(
      new ServiceError(
        400,
        "engine_query_failed",
        "The query failed.",
        undefined,
        { field: "dataset", suggestion: "Check the dataset.", detail },
      ),
    ),
  ).toEqual({
    status: 400,
    code: "engine_query_failed",
    message: "The query failed.",
    field: "dataset",
    suggestion: "Check the dataset.",
    detail,
  });
  expect(
    refusalOf(new ServiceError(403, "forbidden", "No.")),
  ).not.toHaveProperty("detail");
});
