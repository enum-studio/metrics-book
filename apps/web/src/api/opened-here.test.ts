import { afterEach, expect, it } from "vitest";
import { api, OPENED_HERE_HEADER } from "./client";

afterEach(() => {
  document.documentElement.removeAttribute("data-opened-here");
});

it.each([true, false])(
  "sends the opened-here header only from a document the api marked (%s)",
  async (marked) => {
    const sent: Request[] = [];
    document.documentElement.toggleAttribute("data-opened-here", marked);
    await api.GET("/api/v1/me", {
      baseUrl: "http://localhost",
      fetch: (request: Request) => {
        sent.push(request);
        return Promise.resolve(Response.json({}));
      },
    });
    expect(sent).toHaveLength(1);
    expect(sent[0]?.headers.get(OPENED_HERE_HEADER)).toBe(marked ? "1" : null);
  },
);
