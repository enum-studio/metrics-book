import { QueryClient } from "@tanstack/react-query";
import { expect, it, vi } from "vitest";

const preloadRenderers = vi.fn();
vi.mock("./blocks/renderers", () => ({ preloadRenderers }));

const { openPagePath, preloadKeptRenderers } = await import("./open-page");

it.each([
  ["/pages/management/overview", "management/overview"],
  ["/pages/a%20b/c", "a b/c"],
  ["/pages/", null],
  ["/pages/%E0%A4%A", null],
  ["/catalog", null],
])("names the page %s opens", (pathname, path) => {
  expect(openPagePath(pathname)).toBe(path);
});

it("starts the renderers the kept definition names, and nothing without one", () => {
  const client = new QueryClient();
  preloadKeptRenderers(client, "management/overview");
  expect(preloadRenderers).not.toHaveBeenCalled();
  const page = { sections: [{ blocks: [{ trend: {} }] }] };
  client.setQueryData(["pages", "page", "management/overview"], page);
  preloadKeptRenderers(client, "management/overview");
  expect(preloadRenderers).toHaveBeenCalledWith(page);
});
