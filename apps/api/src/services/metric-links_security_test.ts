import { describe, expect, it } from "vitest";
import {
  cutToSummary,
  definesReference,
  linkedDatasets,
  linksOnly,
  namesMetrics,
} from "./metric-links.js";
import {
  definitionTexts,
  describedMetricTexts,
  distinctionOf,
  redactionOf,
  type MetricTextParts,
} from "./metric-text.js";
import { blockVisible, visibleHint } from "./pages.js";
import { readableDescriptions, readableValueNames } from "./value-names.js";

// A link to a metric holds words its writer chose, and they can name a metric
// the reader may not see. This reader sees sales and not finance. SECRET stands
// for words that name the finance metric, and `margin` is its key.

const TEMPLATE = "template:shop@1";
const node = (id: string, kind = "metric") => ({
  id,
  name: id.slice(id.search(/[^:.]*$/u)),
  kind,
});
const visible = [
  node("metric:sales.net_sales"),
  node("metric:sales.orders"),
  node(`${TEMPLATE}/metric:shop.margin`),
];
const redactionFor = (seen: typeof visible, more: typeof visible = []) =>
  redactionOf({
    metrics: seen,
    fields: [],
    models: [],
    all: [
      ...visible,
      node("metric:finance.margin"),
      node("dataset:sales", "dataset"),
      node("dataset:finance", "dataset"),
      ...more,
    ],
    edges: [],
  } satisfies MetricTextParts);
const redact = redactionFor(visible);
const ID = "metric:sales.net_sales";
const OPEN = "/catalog/metrics/sales/net_sales";
const CLOSED = "/catalog/metrics/finance/margin";
const own = `[the net](${OPEN})`;
const hidden = `[SECRET words](${CLOSED})`;

/** Nothing this reader may not see is in the text. */
function clean(text: string | null | undefined, from: string) {
  expect(text ?? "", from).not.toMatch(/SECRET|margin|finance/iu);
}

it("takes a link to a hidden or missing metric out whole, and keeps a visible one", () => {
  for (const [text, shown] of [
    [`Less ${hidden}, by day.`, "Less another metric, by day."],
    [`Less ${own}, by day.`, `Less ${own}, by day.`],
    [`${hidden}${hidden}`, "another metricanother metric"],
    [`[${hidden}]`, "[another metric]"],
    [`**${hidden}**`, "**another metric**"],
    [`\`${hidden}\``, "`another metric`"],
    [`[SECRET\n  words](${CLOSED})`, "another metric"],
    [`[SECRET (EUR) *words*](${CLOSED})`, "another metric"],
    // The dataset and the key must both be a visible metric's, as written.
    ["[SECRET](/catalog/metrics/sales/margin)", "another metric"],
    ["[SECRET](/catalog/metrics/finance/net_sales)", "another metric"],
    ["[SECRET](/catalog/metrics/sales/no_such)", "another metric"],
    ["[SECRET](/catalog/metrics/sales/NET_SALES)", "another metric"],
    // The words of a visible link can name a hidden metric.
    [`[margin](${OPEN})`, `[another metric](${OPEN})`],
    [`[sales less margin](${OPEN})`, `[sales less another metric](${OPEN})`],
    // The older form is as strict as it was.
    ["[[margin]] and [[net_sales]]", "another metric and [[net_sales]]"],
  ] as const)
    expect(redact(text, ID), text).toBe(shown);
});

it("reads an address in the text's own scope", () => {
  const id = `${TEMPLATE}/metric:shop.margin`;
  const link = "[Margin](/catalog/metrics/shop/margin)";
  expect(redact(link, id)).toBe(link);
  expect(redact(link, ID)).toBe("another metric");
  expect(redact(own, id)).toBe("another metric");
});

const EVERY_SPELLING = [
  "/CATALOG/Metrics/finance/margin",
  "//catalog/metrics/finance/margin",
  "/catalog//metrics/finance/margin",
  "/catalog/./metrics/finance/margin",
  "/catalog/terms/../metrics/finance/margin",
  "/catalog/(a)/../metrics/finance/margin",
  "catalog/metrics/finance/margin",
  "../catalog/metrics/finance/margin",
  "/catalog\\metrics\\finance\\margin",
  "\\/catalog\\/metrics\\/finance\\/margin",
  "/catalog/metrics/finance/mar\\gin",
  "/catalog%2Fmetrics%2Ffinance%2Fmargin",
  "/catalog%252Fmetrics%252Ffinance/margin",
  "/c%61talog/metrics/finance/m%61rgin",
  "&#47;catalog&#x2F;metrics&sol;finance/margin",
  "/c&#97;talog/metrics/finance/margin",
  "&#37;2Fcatalog/metrics/finance/margin",
  "/cata\u200blog/metrics/finance/margin",
  `https://example.com${CLOSED}`,
  `//example.com${CLOSED}`,
  `${CLOSED}/`,
  `${CLOSED}/values`,
  `${CLOSED}?by=day`,
  `${CLOSED}#top`,
  "/catalog/metrics/finance%2Fmargin",
  "/catalog/metrics/",
  // A visible metric's address in another spelling goes too: the shape decides.
  `${OPEN}/`,
];

it.each(EVERY_SPELLING)("passes no words on beside the address %s", (href) => {
  for (const text of [
    `Less [SECRET](${href}).`,
    `Less [SECRET](<${href}>).`,
    `Less [SECRET]( ${href} ).`,
    `Less [SECRET](${href} "SECRET").`,
    `Less [SECRET](${href}\n'SECRET').`,
    `Less ![SECRET](${href}).`,
    `Less [SECRET][m] and [SECRET].\n\n[m]: ${href}`,
    `[m]:\n  <${href}> "SECRET"\n\nLess [SECRET][m], [M][] SECRET.`,
    `> [m]:\n> ${href}\n\n[SECRET][m]`,
    `<a href="${href}">SECRET</a>`,
    `SECRET <${href}>`,
  ]) {
    const shown = redact(text, ID);
    clean(shown, text);
    expect(shown, text).toContain("another metric");
    // What stands apart from it stays.
    if (!text.includes("]:"))
      expect(redact(`Kept.\n\n${text}\n\nKept.`, ID), text).toMatch(
        /^Kept\.\n\n[^]*\n\nKept\.$/u,
      );
  }
});

it("passes no words on beside an address with a space in it", () => {
  const text = "See [SECRET](</catalog/a b/../metrics/finance/margin>).";
  clean(redact(text, ID), text);
});

it.each([
  ["a bracket in the words", `[SECRET [a] SECRET](${CLOSED})`],
  ["a link in the words", `[SECRET ${own} SECRET](${CLOSED})`],
  ["an image in the words", `[SECRET ![SECRET](/a.png) b](${CLOSED})`],
  ["an escaped bracket", `[SECRET \\[a](${CLOSED})`],
  ["an escaped closing bracket", `[SECRET \\] SECRET](${CLOSED})`],
  ["a bracket in code", `[SECRET \`[\` a](${CLOSED})`],
  ["a closing bracket in code", `[SECRET \`]\` SECRET](${CLOSED})`],
  ["a link in code in the words", `[SECRET \`[a](${CLOSED})\` b](${CLOSED})`],
  ["an old link in the words", `[SECRET [[net_sales]] SECRET](${CLOSED})`],
  ["a link in a link", `[SECRET [SECRET](${CLOSED})](${CLOSED})`],
  ["a visible link's closing half", `[SECRET \\](${OPEN}) SECRET](${CLOSED})`],
  ["a blank line in the words", `[SECRET\n\nSECRET](${CLOSED})`],
  ["a blank line of Windows", `[SECRET\r\n\r\nSECRET](${CLOSED})`],
  ["a quoted link over two lines", `> [SECRET\n> SECRET](${CLOSED})`],
  ["a space before the address", `[SECRET] (${CLOSED})`],
])("passes no words on with %s", (_, text) => {
  clean(redact(`See ${text} for more.`, ID), text);
  clean(redact(`- ${own}: ${text}`, ID), text);
});

it("passes nothing on of a link cut anywhere", () => {
  for (const text of [
    `See ${hidden}`,
    `See [SECRET](https://example.com${CLOSED})`,
    `See [SECRET](<${CLOSED}>)`,
    `See [SECRET](/catalog%2Fmetrics/finance/margin)`,
    `See [SECRET [a] SECRET](${CLOSED})`,
    `See ![SECRET](${CLOSED})`,
    "See [[margin]]",
    "See [[finance.margin]]",
  ])
    for (let at = "See [S".length; at < text.length; at++) {
      const cut = text.slice(0, at);
      // Cut between the two halves, it is words in brackets like any other.
      if (/[^\]]\]$/u.test(cut) && !cut.startsWith("See [[")) continue;
      expect(redact(cut, ID) ?? "", cut).not.toMatch(
        /S(?:E(?:C(?:R(?:E(?:T)?)?)?)?)?\b|\[\[(?:finance\.)?m/u,
      );
    }
  // Where the build cuts at 240 characters, that is known too.
  const full = `${"y ".repeat(116)}[SECRET]`;
  expect(full).toHaveLength(240);
  clean(redact(full, ID), full);
  // The build's first sentence can end inside the words.
  clean(redact("See [SECRET excl.", ID), "a sentence's end");
  // A visible key a cut left open is still read, unless a hidden one starts so.
  expect(redact("See [[net_sal", ID)).toBe("See [[net_sal");
  // Nothing that is replaced is read again.
  const another = redactionFor(visible, [node("metric:finance.another")]);
  expect(another("See [[marg", ID)).toBe("See another metric");
  expect(another(`See ${hidden}`, ID)).toBe("See another metric");
});

it("leaves every other text as it is", () => {
  for (const text of [
    "See [churn](/catalog/terms/term:churn) and [a page](/pages/overview).",
    "See [every metric](/catalog/metrics) or [the site](https://example.com).",
    "Open for [0, 30) days, or [-1.5, 2) and (3, 4].",
    "- [ ] one\n- [x] two[^1]\n\n[^1]: As said in [1].",
    `[^1]: ${own}`,
    "A [half open] bracket ] and 50% & more \\_ here",
    "[[net_sales]] and [[",
    `A \\[bracket\\] of its own, then ${own}.`,
  ])
    expect(redact(text, ID), text).toBe(text);
});

it("answers alike whether the metric is hidden or missing", () => {
  const missing = redactionOf({
    metrics: visible,
    fields: [],
    models: [],
    all: visible,
    edges: [],
  });
  for (const href of [CLOSED, ...EVERY_SPELLING])
    for (const text of [`[Words](${href}) here`, `[a][m]\n\n[m]: ${href}`])
      expect(redact(text, ID), text).toBe(missing(text, ID));
});

describe("a metric's sections", () => {
  it("withholds a formula and its AQL that link a hidden metric", () => {
    for (const formula of [
      `${own} less ${hidden}`,
      `${own} less [SECRET](${CLOSED} "x")`,
    ]) {
      const documentation = { Formula: formula, "Watch out": "Late." };
      expect(
        definitionTexts(redact, ID, formula, "net_sales", documentation),
      ).toEqual({
        formula: null,
        aql: null,
        definition_hidden: true,
        documentation: { "Watch out": "Late." },
      });
      expect(
        describedMetricTexts(
          redact,
          ID,
          `Sales.\n**Formula:** ${formula}\n**Watch out:** Late.`,
          "net_sales",
        ),
      ).toEqual({
        description: "Sales.\n**Watch out:** Late.",
        aql: null,
      });
    }
    const kept = `${own} / [orders](/catalog/metrics/sales/orders)`;
    expect(
      definitionTexts(redact, ID, kept, "a / b", { Formula: kept }),
    ).toEqual({
      formula: kept,
      aql: "a / b",
      documentation: { Formula: kept },
    });
  });

  const stays = `- ${own}: either way, it stays`;
  it.each([
    `- ${hidden}: SECRET reason`,
    `${hidden}: SECRET reason`,
    `-   ${hidden}: SECRET reason`,
    `* ${hidden}: SECRET reason`,
    `1. ${hidden}: SECRET reason`,
    `> ${hidden}: SECRET reason`,
    `- **${hidden}**: SECRET reason`,
    `- ${hidden}: same way, it is\n  SECRET reason`,
    `- ${hidden}: same way, it is\nSECRET reason`,
    `- ${hidden}: same way\n  - SECRET reason\n  - ${own} less a SECRET`,
    `- ${hidden}: same way\n\n  SECRET reason`,
    `- [ ] ${hidden}: SECRET reason`,
    `| ${hidden} | SECRET reason |`,
    `- Look at ${hidden} (EUR): SECRET reason`,
    `- SECRET reason that carries on to\n  ${hidden}`,
    `- ${own} and ${hidden}: SECRET reason`,
    `- ${hidden}: same way, it is\n${own} less a SECRET`,
    `- ${own}: both follow ${hidden}, SECRET reason`,
    `- ${own}: SECRET reason that carries on to\n  ${hidden}`,
    `- ${own}: SECRET reason that carries on to\n${own} less ${hidden}`,
    // A link over two lines leaves neither half.
    `- ${own}: like [SECRET\n  words](${CLOSED})`,
    `- ${own}: like [SECRET\n*words*](${CLOSED})`,
    `- ${own}: like [SECRET](${CLOSED}\n"SECRET"): it follows`,
    `- ${own}: like [SECRET words][m]\n\n[m]: ${CLOSED}`,
    `"${own}": SECRET\n*words*](${CLOSED})`,
    // Both forms beside each other.
    `- [[margin]]: SECRET reason\n- ${hidden}: SECRET reason`,
    `- [[net_sales]]: like ${hidden}, SECRET`,
    `- ${own}: like [[margin]], SECRET`,
  ])("says nothing of a hidden metric in %j", (text) => {
    for (const section of ["Use instead", "When it moves"]) {
      const { documentation } = definitionTexts(redact, ID, null, null, {
        [section]: `${text}\n${stays}`,
      });
      clean(documentation[section], text);
      clean(
        describedMetricTexts(
          redact,
          ID,
          `Sales.\n**${section}:** ${text}\n${stays}\n**Watch out:** Late.`,
          null,
        ).description,
        text,
      );
    }
    clean(
      distinctionOf({ use_instead: text, not_the_same_as: null }, ID, redact)
        .use_instead,
      text,
    );
  });

  it("keeps the lines about one visible metric", () => {
    const old = "- [[orders]]: it stays";
    expect(
      definitionTexts(redact, ID, null, null, {
        "Use instead": `${stays}\n- ${hidden}: SECRET\n${old}`,
      }).documentation,
    ).toEqual({ "Use instead": `${stays}\n${old}` });
  });

  it("reads a name that another section gives a metric's address", () => {
    const sections = {
      "Watch out": "Like [SECRET][m].",
      Question: `How much?\n\n[m]: ${CLOSED}`,
    };
    expect(definitionTexts(redact, ID, "a", "a", sections)).toEqual({
      formula: null,
      aql: null,
      definition_hidden: true,
      documentation: {},
    });
    const described = describedMetricTexts(
      redact,
      ID,
      `**Watch out:** ${sections["Watch out"]}\n**Question:** ${sections.Question}`,
      "a",
    );
    expect(described).toEqual({ description: "another metric", aql: null });
  });

  it("reads a comment in AQL as prose, over its lines too", () => {
    for (const aql of [
      `a // like ${hidden}\n+ b`,
      `a // like [SECRET\n  // words](${CLOSED})\n+ b`,
      `a // [SECRET](${CLOSED} "x")\n+ b`,
    ])
      clean(redact(aql, ID, "aql"), aql);
  });
});

it("gives a hint, a text and a value's meaning only with links to open datasets", () => {
  const datasets = new Set(["sales"]);
  const names = (text: string) =>
    readableValueNames(
      {
        value_names: [
          {
            field: "orders.status",
            datasets: ["sales"],
            descriptions: { open: text, paid: "Paid." },
          },
        ],
      },
      { rowRules: () => [] },
      datasets,
    )["orders.status"]?.descriptions;
  for (const text of [
    `See ${hidden}.`,
    `See ${own} and ${hidden}.`,
    ...EVERY_SPELLING.map((href) => `See [SECRET](${href}).`),
    `See [SECRET][m].\n\n[m]: ${CLOSED}`,
    `[SECRET \`[\` a](${CLOSED})`,
  ]) {
    expect(linksOnly(text, datasets), text).toBe(false);
    // Whatever the build lists, or an older build left out.
    expect(visibleHint({ hint: text }, datasets), text).toEqual({});
    expect(blockVisible({ prose: { text } }, datasets, datasets), text).toBe(
      false,
    );
    expect(names(text), text).toEqual({ paid: "Paid." });
  }
  const text = `See ${own}, [all](/catalog/metrics) and [[orders]].`;
  expect(visibleHint({ hint: text }, datasets)).toEqual({ hint: text });
  expect(blockVisible({ prose: { text } }, datasets, datasets)).toBe(true);
  // What a value means is plain text, where nothing takes a `[[key]]` out.
  expect(names(text)).toEqual({ paid: "Paid." });
  const plain = text.replace("[[orders]]", "more");
  expect(names(plain)).toEqual({ open: plain, paid: "Paid." });
  expect(linkedDatasets(`${own} ${hidden} ${own}`)).toEqual([
    "sales",
    "finance",
  ]);
  expect(linkedDatasets(`${own} ${CLOSED}`)).toBeUndefined();
  expect(namesMetrics(hidden) && namesMetrics("[[a]]")).toBe(true);
  expect(namesMetrics("See [all](/catalog/metrics).")).toBe(false);
});

it.each([
  "Orders placed in [start, end), by day.",
  "Paid in [2026-01-01, 2026-02-01), added up.",
  "In [day 1, day 30).",
])("keeps %j whole for everyone", (text) => {
  expect(redact(text, ID)).toBe(text);
});

it("leaves out what a value means where the text links a metric that is not the reader's", () => {
  const datasets = new Set(["sales"]);
  expect(
    readableDescriptions(
      { paid: "Money came.", open: `See ${hidden}.`, old: "See [[margin]]." },
      datasets,
    ),
  ).toEqual({ paid: "Money came." });
  expect(readableDescriptions({ open: hidden }, datasets)).toBeUndefined();
});

it.each([
  [`[m]: ${CLOSED}`, true],
  [`[m]:\n> <${CLOSED}>`, true],
  [`[m]: https://a.example${CLOSED} and ]: nothing`, true],
  [`catalog/]:${CLOSED}`, true],
  [`]: catalog/ [m]: ${CLOSED}`, true],
  [`[m]: https://${"\u{1f600}".repeat(280)}${CLOSED}`, true],
  [`]: words, then ${CLOSED}`, false],
  ["[m]: https://a.example/catalog/", false],
])("reads whether %j names an address", (text, named) => {
  expect(definesReference(text)).toBe(named);
});

it("cuts a summary outside an address", () => {
  const text = `${"y ".repeat(110)}${own} is what counts.`;
  expect(cutToSummary(text)).toBe(
    `${"y ".repeat(110)}the net is what counts.`.slice(0, 240),
  );
  expect(cutToSummary(own)).toBe(own);
});

it.each([
  "[",
  "[[a ",
  "[a ",
  "[a](",
  "[a](/catalog/metrics/",
  `[a](${CLOSED} `,
  `${hidden} `,
  "catalog/",
  "/catalog/metrics",
  "]:catalog/",
  "[a]: ",
  "\\",
  "&#47;",
  "%2",
  "\n",
  "\n ",
  " ",
  "[a\n",
])("reads a long text of %j in linear work", (token) => {
  const text = token.repeat(Math.ceil(400_000 / token.length));
  const started = performance.now();
  redact(text, ID);
  redact(`[a](${text}`, ID);
  redact(`[a${text}]`, ID);
  expect(performance.now() - started).toBeLessThan(5000);
});
