import { fileURLToPath } from "node:url";
import { format } from "prettier";
import { expect, it } from "vitest";
import { startCliStack } from "../../test/cli/cli-stack.js";

it("records report wire answers and renders every CLI report command", async () => {
  const stack = await startCliStack();
  try {
    const identity = await stack.apiKey("viewer");
    const key = identity.environment["MB_API_KEY"];
    if (key === undefined) throw new Error("fixture API key is absent");
    const answers: Record<string, unknown> = {};
    for (const [operation, leaf, suffix] of [
      ["list_reports", "list", ""],
      ["get_report", "show", `/${stack.report}`],
      ["get_report_definition", "definition", `/${stack.report}/definition`],
    ]) {
      if (operation === undefined || leaf === undefined || suffix === undefined)
        throw new Error("report operation is absent");
      const response = await fetch(`${stack.baseUrl}/api/v1/reports${suffix}`, {
        headers: { authorization: `Bearer ${key}` },
        signal: AbortSignal.timeout(10_000),
      });
      expect(response.status).toBe(200);
      const answer: unknown = await response.json();
      answers[operation] = answer;
      const argv = [
        "reports",
        leaf,
        ...(leaf === "list" ? [] : [stack.report]),
      ];
      const json = await stack.run([...argv, "--json"], identity);
      expect(json.exitCode).toBe(0);
      expect(json.document?.data).toEqual(answer);
      const text = await stack.run(argv, identity);
      expect(text.exitCode).toBe(0);
      expect(text.stdout).toContain(`Path: ${stack.report}`);
      if (leaf === "definition") {
        expect(text.stdout).toContain(`HTML:\n<h1>${stack.report}</h1>`);
      } else {
        expect(text.stdout).toContain('Audience: "viewer"\nOwner: test');
        expect(text.stdout).toContain("Endorsed: false");
        expect(text.stdout).toContain("Image: none");
        expect(text.stdout).toContain('Folder: {"label":');
        expect(text.stdout).toContain('"order":0');
        expect(text.stdout).toContain("Description: Synthetic CLI report.");
      }
    }
    // Only fixture identifiers vary; the API produces every field and value.
    const prefix = stack.report.slice(0, stack.report.lastIndexOf("/"));
    const recorded = JSON.stringify(answers, null, 2)
      .replaceAll(stack.report, "sales/daily.html")
      .replaceAll(stack.sales, "sales")
      .replaceAll(prefix, "sales");
    await expect(
      await format(recorded, { parser: "json" }),
    ).toMatchFileSnapshot(
      fileURLToPath(
        new URL(
          "../../../cli/tests/remote/fixtures/reports.json",
          import.meta.url,
        ),
      ),
    );
  } finally {
    await stack.close();
  }
});
