// The blog's feed, /blog/rss.xml: every post, newest first.
import type { APIRoute } from "astro";
import { getCollection } from "astro:content";
import { LINKS } from "../../links";

const xml = (text: string) =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

export const GET: APIRoute = async ({ site }) => {
  const posts = (await getCollection("blog")).sort(
    (a, b) =>
      b.data.published.getTime() - a.data.published.getTime() ||
      a.id.localeCompare(b.id),
  );
  const items = posts.map(({ id, data }) => {
    const url = new URL(`${LINKS.blog}${id}/`, site).href;
    return `<item><title>${xml(data.headline)}</title><link>${url}</link><guid>${url}</guid><pubDate>${data.published.toUTCString()}</pubDate><description>${xml(data.description)}</description></item>`;
  });
  const feed = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">
<channel>
<title>Metrics Book blog</title>
<link>${new URL(LINKS.blog, site).href}</link>
<atom:link href="${new URL(`${LINKS.blog}rss.xml`, site).href}" rel="self" type="application/rss+xml"/>
<description>Hard problems in data and BI, taken apart.</description>
<language>en</language>
${items.join("\n")}
</channel>
</rss>
`;
  return new Response(feed, {
    headers: { "Content-Type": "application/rss+xml; charset=utf-8" },
  });
};
