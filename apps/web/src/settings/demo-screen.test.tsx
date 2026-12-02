import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import DemoSettingsScreen from "./demo-screen";

it("says the demo has no example of a settings page instead of rendering nothing", () => {
  const html = renderToStaticMarkup(
    <DemoSettingsScreen pathname="/admin/usage" label="Usage" />,
  );
  expect(html).toContain("<h1");
  expect(html).toContain("Usage");
  expect(html).toContain("data-empty-state");
  expect(html).not.toMatch(/sign in/i);
});
