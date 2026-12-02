// A Markdown copy of every docs page at its address with .md on the end.
import type { APIRoute, GetStaticPaths } from "astro";
import { BASE, docsPages, originOf } from "../lib/docs-pages";
import { type DocsPage, markdownCopy, pageUrl } from "../lib/llms";

export const getStaticPaths = (async () =>
  [...(await docsPages()).values()].map((page) => ({
    params: { slug: page.id },
    props: { page },
  }))) satisfies GetStaticPaths;

export const GET: APIRoute<{ page: DocsPage }> = ({ props, site }) =>
  new Response(
    markdownCopy(
      props.page,
      `${originOf(site)}${pageUrl(BASE, props.page.id)}`,
    ),
    {
      headers: { "Content-Type": "text/markdown; charset=utf-8" },
    },
  );
