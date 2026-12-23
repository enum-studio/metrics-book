import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { request } from "@playwright/test";
import { roleUrl, startStack } from "./check-ui-stack.ts";
import { loadReportCatalog } from "../../api/src/access/report-catalog.ts";
import { deadlinedPool } from "../../api/src/services/deadlined-pool.ts";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const output = process.argv[2];
const publicKey: unknown = JSON.parse(
  readFileSync(process.argv[3] ?? "", "utf8"),
);
if (!output) throw new Error("A fixture output path is required");
let project = "";
const stack = await startStack(
  process.env.MB_PREVIEW_SPA_DIR ?? join(root, "apps/web/dist"),
  (folder) => {
    project = folder;
    const brandPath = join(folder, "brand/brand.json");
    const brand: unknown = JSON.parse(readFileSync(brandPath, "utf8"));
    if (typeof brand !== "object" || brand === null)
      throw new Error("Missing fixture brand");
    writeFileSync(
      brandPath,
      JSON.stringify({ ...brand, locale: "da-DK", currency: "DKK" }),
    );
    const reports = [...loadReportCatalog(folder).values()].map((report) => ({
      ...report,
      audience: report.path.endsWith("/executive/profit.html")
        ? ["admin"]
        : report.audience,
    }));
    writeFileSync(
      join(folder, "catalog/reports.json"),
      JSON.stringify({ reports }),
    );
    // A statement that prints every kind of block, for the printed-statement
    // test: it reads the PDF's text for controls and for a heading left alone
    // at the foot of a page. The fillers set where each page breaks.
    const filler = (title: string, repeat: number) =>
      `  - title: ${title}
    blocks:
      - prose:
          text: "${"Spacer paragraph. ".repeat(repeat)}"
`;
    const trend = (title: string) => `  - title: ${title}
    blocks:
      - trend:
          metrics:
            - total_net_sales_excl_vat
            - number_of_orders
          grain: day
`;
    // The custom frame is a box of fixed height that cannot split across pages,
    // the shape the map has: it moves whole, and its heading must go with it.
    const framed = (title: string) => `  - title: ${title}
    blocks:
      - trend:
          metrics:
            - total_net_sales_excl_vat
          grain: month
          draw: step_chart
`;
    const pivot = (title: string) => `  - title: ${title}
    blocks:
      - pivot:
          rows: fct_orders_base__orders.shipping_country_code
          columns: fct_orders_base__orders.channel
          metrics: [total_net_sales_excl_vat, number_of_orders]
          totals: true
`;
    mkdirSync(join(folder, "pages/print_probe"), { recursive: true });
    writeFileSync(
      join(folder, "pages/print_probe/[product].yml"),
      `page: Print probe
filters:
  - period
sections:
  - blocks:
      - statement:
          label: dim_products_base__products.product_title
          dataset: ecommerce_sales
          size: a4
          facts:
            - dim_products_base__products.product_category
            - dim_products_base__products.brand
${filler("Filler A", 30)}${trend("Trend one")}${filler("Filler B", 12)}${pivot("Pivot one")}${filler("Filler C", 40)}${trend("Trend two")}${pivot("Pivot two")}${filler("Filler D", 25)}${trend("Trend three")}${filler("Filler E", 10)}${framed("Frame one")}${filler("Filler F", 17)}${framed("Frame two")}${filler("Filler G", 24)}${framed("Frame three")}${filler("Filler H", 31)}${framed("Frame four")}  - title: Orders of this product
    blocks:
      - table:
          rows: fct_orders_base__orders.order
          label: fct_orders_base__orders.order_number
          sort: fct_orders_base__orders.order_created_date
          direction: asc
          columns:
            - dimension: order_created_date
              label: Date
            - dimension: sales_channel
              label: Channel
            - metric: total_net_sales_excl_vat
              label: Net sales
`,
    );
    // A dimension-only table reads the sample orders regardless of today's
    // date. The introductory text leaves the table to span several sheets.
    writeFileSync(
      join(folder, "pages/dashboard_print_probe.yml"),
      `page: Dashboard print probe
exports:
  - pdf
sections:
${filler("Dashboard introduction", 100)}${filler("Order history", 65)}  - title: Order details
    blocks:
      - table:
          dataset: ecommerce_sales
          rows: fct_orders_base__orders.order
          sort: fct_orders_base__orders.order
          direction: asc
          page_size: 120
          search: true
          csv: true
          columns:
            - dimension: order_created_date
              label: Ordered on
`,
    );
    // A statement without a label prints the key its page was opened for. No
    // value of the sample shop holds a slash or a percent sign, so the orders'
    // traffic source gets both here, before anfra reads it: a key rows do have.
    const orders = join(
      folder,
      "semantic/models/templates/ecommerce/orders_base/fct_orders_base__orders.model.aml",
    );
    const source = "definition: @sql {{ #SOURCE.landing_utm_source }};;";
    const model = readFileSync(orders, "utf8");
    if (model.split(source).length !== 2)
      throw new Error(
        "The orders model defines landing_utm_source another way",
      );
    writeFileSync(
      orders,
      model.replace(
        source,
        "definition: @sql {{ #SOURCE.landing_utm_source }} || ' 50% 1/2';;",
      ),
    );
    mkdirSync(join(folder, "pages/key_probe"), { recursive: true });
    writeFileSync(
      join(folder, "pages/key_probe/[landing_utm_source].yml"),
      `page: Key probe
filters:
  - period
sections:
  - blocks:
      - statement:
          dataset: ecommerce_sales
          size: a4
  - title: Orders of this key
    blocks:
      - table:
          rows: fct_orders_base__orders.order
          columns:
            - dimension: landing_utm_source
              label: Source
            - metric: total_net_sales_excl_vat
              label: Net sales
`,
    );
    // Opened under a channel nothing was sold in, no tile here has a number and
    // the trend has nothing to draw. The first tile's rule never holds;
    // the second has no rule, so it stays with "No value".
    mkdirSync(join(folder, "pages/empty_probe"), { recursive: true });
    writeFileSync(
      join(folder, "pages/empty_probe/[product].yml"),
      `page: Empty probe
exports:
  - pdf
filters:
  - period
  - channel
sections:
  - title: Figures of this product
    blocks:
      - kpi_tiles:
          metrics:
            - metric: total_net_sales_excl_vat
              label: Never sold here
              applies_when:
                dim_products_base__products.product_category: [none-such]
            - metric: average_order_value_excl_vat
              label: Sold elsewhere
  - title: Trend of this product
    blocks:
      - trend:
          metrics:
            - total_net_sales_excl_vat
`,
    );
    // Three blocks wider than a slide or a sheet of paper, whose every column
    // the exports have to show (test_wide_exports.py).
    writeFileSync(
      join(folder, "pages/wide_probe.yml"),
      `page: Wide probe
filters:
  - period
  - compare
sections:
  - title: Statement by month
    blocks:
      - profit_and_loss:
          lines:
            - metric: total_net_sales_on_order_lines_excl_vat
              label: Net sales
              base: true
            - metric: total_cost_of_goods_sold_excl_vat
              label: Cost of goods sold
              sign: -1
            - metric: total_gross_profit_excl_vat
              label: Gross profit
              total: true
  - title: Pivot by brand
    blocks:
      - pivot:
          rows: fct_orders_base__orders.shipping_country_code
          columns: dim_products_base__products.brand
          metrics: [total_net_sales_excl_vat]
          totals: true
  - title: Table with many metrics
    blocks:
      - table:
          rows: fct_orders_base__orders.shipping_country_code
          columns:
            - metric: total_net_sales_excl_vat
            - metric: number_of_orders
            - metric: average_order_value_excl_vat
            - metric: share_of_net_sales_at_full_price
            - metric: markdown_rate
            - metric: share_of_orders_with_discount_code
            - metric: return_rate_items
            - metric: total_gross_sales_excl_vat
            - metric: total_markdowns_excl_vat
            - metric: total_promotional_discounts_excl_vat
            - metric: total_net_sales_before_refunds_excl_vat
            - metric: total_refunds_excl_vat
            - metric: average_number_of_items_per_order
            - metric: average_sales_price_excl_vat
            - metric: total_discounts_excl_vat
            - metric: total_gift_card_sales_excl_vat
            - metric: total_new_customer_net_sales_excl_vat
            - metric: total_order_value_incl_vat
`,
    );
    // The page catalog was written when the project was staged, before these pages.
    execFileSync(
      "uv",
      [
        "run",
        "--frozen",
        "python",
        "-c",
        "import sys; from pathlib import Path; " +
          "from metrics_book.page_catalog import page_catalog_json; " +
          "root = Path(sys.argv[1]); " +
          "(root / 'catalog/pages.json').write_text(page_catalog_json(root))",
        folder,
      ],
      { cwd: root, stdio: ["ignore", "inherit", "inherit"] },
    );
    const accounts = join(folder, "access/service_accounts.yml");
    writeFileSync(
      accounts,
      `- name: report_preview
  owner: data@example.com
  roles: [viewer, finance_viewer, no_access]
  attributes: {}
  credential_kinds: [key_pair]
  max_key_age_days: 90
`,
    );
  },
  false,
  false,
  "report_previews",
);
const context = await request.newContext({
  baseURL: stack.baseURL,
  storageState: stack.storageState,
});
const uploaded = await context.post(
  "/api/v1/admin/service-accounts/report_preview/keys",
  { data: publicKey, headers: { origin: stack.baseURL } },
);
if (uploaded.status() !== 201)
  throw new Error(`Key enrollment failed: ${String(uploaded.status())}`);
const pool = deadlinedPool(roleUrl("migrator"));
const before = await pool.query<{ id: number }>(
  "select coalesce(max(id),0) as id from audit_event",
);
mkdirSync(join(root, ".metrics_book/state/i-6diz"), { recursive: true });
writeFileSync(
  output,
  JSON.stringify({
    origin: stack.baseURL,
    project,
    api_log: stack.apiLog,
    server_pid: process.pid,
    database_port: new URL(roleUrl("jobs_rw")).port,
    database_name: new URL(roleUrl("jobs_rw")).pathname.slice(1),
    git_sha: execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: root,
      encoding: "utf8",
    }).trim(),
    audit_after: before.rows[0]?.id,
  }),
);
await new Promise<void>((resolve) => {
  process.once("SIGTERM", resolve);
  process.once("SIGINT", resolve);
});
await context.dispose();
await pool.end();
await stack.close();
