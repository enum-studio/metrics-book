import type { APIRoute } from "astro";
import { BASE, docsPages, originOf } from "../lib/docs-pages";
import { llmsIndex } from "../lib/llms";
import { SIDEBAR } from "../sidebar.mjs";

export const GET: APIRoute = async ({ site }) =>
  new Response(llmsIndex(SIDEBAR, await docsPages(), originOf(site), BASE), {
    headers: { "Content-Type": "text/plain; charset=utf-8" },
  });
