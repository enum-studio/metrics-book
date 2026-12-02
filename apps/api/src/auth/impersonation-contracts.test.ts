import { expectTypeOf, it } from "vitest";
import type { AuthDeps } from "./auth.js";
import type { Authorizer } from "../access/authorize.js";
import type { createAuditLog } from "../audit/audit-log.js";
import type { Pool } from "pg";

it("requires the dependencies that enforce impersonation in production", () => {
  expectTypeOf<AuthDeps["authorizer"]>().toEqualTypeOf<Authorizer>();
  expectTypeOf<Authorizer["hasAdminPermission"]>()
    .exclude<undefined>()
    .toEqualTypeOf<Authorizer["hasAdminPermission"]>();
  expectTypeOf<Parameters<typeof createAuditLog>[1]>().toEqualTypeOf<Pool>();
});
