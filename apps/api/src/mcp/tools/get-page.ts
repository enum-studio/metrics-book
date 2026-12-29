import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { pageExportInput } from "../../rest/page-exports.js";
import { reportInput } from "../../rest/validation.js";
import { unavailable } from "../../services/query.js";
import { ANNOTATIONS, type ToolContext } from "../result.js";
import { registerTool } from "../register.js";
import { refuseUnfiltered } from "../../services/page-filter-refusals.js";

export function getPage(server: McpServer, context: ToolContext) {
  registerTool(
    server,
    context,
    "get_page",
    {
      description:
        'Read the Metrics Book first: before you answer your first business question in a session, call get_page("book"), then read its start guide. The Metrics Book is this project\'s guides to how the business works and how its metrics relate; get_page("book") lists the start guide, every area you may see as "book/areas/<area>", and the other guides. Call get_page without path to list visible pages, each with its `purpose`: the questions it answers. A read page carries `about`, the decision and action behind each question. A listed page with `parameter`, such as products/[product], is read for one entity: query `choices.dataset` for `dimension`, with `choices.label` beside it for each display name, then pass the key as `parameter`. Read a page as Markdown, with its applied filters, metric keys, definitions and page link; `layout` names the layout that draws it, a file of the layouts/ folder unless it is standard or fill. A listed page with `needed_filters` reads nothing without them: query `choices.dataset` for `dimension`, then pass the value in `filters`, such as {"customer": ["Acme"]}. A filter in `pick_one_filters` takes one value or none: a second one is refused, so read the page once per value to compare them. A period is a name, such as last_month or year_to_date, never dates; a filter, a period or a value the page cannot read is refused with what it takes. A page may open on a default filter value: send an empty list for that filter to clear it. A text value shows by its name: filter by the stored value, listed under "Stored values" at the end. Outside a code span, a backslash before a punctuation mark is Markdown\'s escape: leave it out of a filter value. To read a trend by another step, name it by its first metric, such as {"trend.net_sales.grain": "week"}: day, week, month, quarter or year, where the chart offers it. A table whose rows fold out says so under it, with the filter that opens them, such as {"table.0.1.open": ["Footwear"]}. Before you explain to a person how to do something in the app, read that screen\'s guide; the list is at get_page("guides"). The page\'s Markdown export permissions apply.',
      inputSchema: reportInput
        .partial()
        .extend(pageExportInput.pick({ filters: true, parameter: true }).shape)
        .strict(),
      annotations: ANNOTATIONS,
    },
    ({ path, ...input }) => {
      const book = context.services.book;
      const guide = path !== undefined && book?.isBookPath(path) === true;
      if (path === undefined || guide) refuseUnfiltered(input, path);
      if (guide)
        return book.markdown(context.principal, path, context.requestId);
      if (!context.services.pageExports) throw unavailable();
      if (path === undefined)
        return context.services.pageExports.list(
          context.principal,
          context.requestId,
        );
      return context.services.pageExports.export(
        context.principal,
        path,
        { ...input, format: "markdown" },
        context.requestId,
        context.responseSignal,
      );
    },
  );
}
