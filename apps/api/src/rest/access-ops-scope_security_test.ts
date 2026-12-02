import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { z } from "zod";
import { approveLogin, startCliStack } from "../../test/cli/cli-stack.js";

it("refuses access:write at the ops queue without enqueuing a job", async () => {
  const stack = await startCliStack({ access: true, ops: true });
  try {
    const admin = await stack.deviceIdentity("admin");
    expect(
      (
        await approveLogin(
          stack,
          "admin",
          ["login", "--scopes", "access:write", "--json"],
          admin,
        )
      ).exitCode,
    ).toBe(0);
    const stored = z
      .record(z.string(), z.object({ access_token: z.string() }))
      .parse(
        JSON.parse(
          await readFile(
            join(admin.home, ".config/mb/access-write.json"),
            "utf8",
          ),
        ),
      );
    const token = z.string().parse(stored[stack.baseUrl]?.access_token);
    const before = await stack.opsQueueCount();
    const response = await fetch(`${stack.baseUrl}/api/v1/ops/jobs/ops_disk`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({}),
    });
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({
      error: "ops_scope_required",
    });
    expect(await stack.opsQueueCount()).toBe(before);
  } finally {
    await stack.close();
  }
});
