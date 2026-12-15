import { queryOptions } from "@tanstack/react-query";
import { accountQueryReference } from "./account-reference";
import { api, read } from "./client";

// Pure, so the page preview's split bundle drops it unused (preview-bundle.test.ts).
export const meQuery = /* @__PURE__ */ queryOptions({
  ...accountQueryReference,
  queryFn: () => read(api.GET("/api/v1/me", { baseUrl: location.origin })),
});
