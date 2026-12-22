import { useQuery } from "@tanstack/react-query";
import { useEffect, useState, type CSSProperties, type ReactNode } from "react";
import { brandQuery, type Brand } from "../shell/brand";

/**
 * The kit specimen (design kit, K7), served at /kit-preview by the page
 * preview's build and shot by `mb kit preview --specimen`. It draws every K3
 * component of packages/kit/kit.css in the project's look, with fixed sample
 * text and no data: it reads the public brand.json, look.css and palette.css
 * and calls no data route. Each state the kit draws stands beside its rest
 * state, from the kit's own rules (`stateRules`), so a still image shows them.
 */

// A pseudo-class, not an escaped colon inside a class name such as
// `.hover\:underline:hover`, which the app's utility classes use.
const STATES: ReadonlyArray<[RegExp, string]> = [
  [/(?<!\\):hover\b/g, '[data-specimen-state~="hover"]'],
  [/(?<!\\):active\b/g, '[data-specimen-state~="pressed"]'],
  [/(?<!\\):focus-visible\b/g, '[data-specimen-state~="focus"]'],
];

/**
 * The kit's hover, pressed and focus rules again, each pseudo-class written as
 * an attribute, so an element marked `data-specimen-state` draws that state
 * with no pointer or keyboard. The rules are read from the loaded kit.css, so
 * the specimen draws a state exactly as the kit does and cannot fall behind.
 */
export function stateRules(sheets: Iterable<CSSStyleSheet>): string[] {
  const rules: string[] = [];
  const visit = (list: CSSRuleList, wrap: (text: string) => string) => {
    for (const rule of Array.from(list)) {
      if (rule instanceof CSSStyleRule) {
        let selector = rule.selectorText;
        for (const [pattern, attribute] of STATES)
          selector = selector.replace(pattern, attribute);
        if (selector !== rule.selectorText)
          rules.push(wrap(`${selector} { ${rule.style.cssText} }`));
      } else if (rule instanceof CSSMediaRule) {
        const media = rule.media.mediaText;
        visit(rule.cssRules, (text) => wrap(`@media ${media} { ${text} }`));
      } else if ("cssRules" in rule && rule.cssRules instanceof CSSRuleList) {
        visit(rule.cssRules, wrap);
      }
    }
  };
  for (const sheet of sheets) {
    let list: CSSRuleList;
    try {
      list = sheet.cssRules;
    } catch {
      continue;
    }
    visit(list, (text) => text);
  }
  return rules;
}

/**
 * Adds each rewritten state rule to the sheet and returns how many it refused.
 * A refused rule draws no state, so the specimen counts it as a failure.
 */
export function insertStateRules(
  sheet: CSSStyleSheet,
  rules: Iterable<string>,
): number {
  let rejected = 0;
  for (const rule of rules) {
    try {
      sheet.insertRule(rule, sheet.cssRules.length);
    } catch {
      rejected += 1;
    }
  }
  return rejected;
}

const sheetStyle: CSSProperties = {
  display: "grid",
  gap: "var(--mb-space-6)",
};
const gridStyle: CSSProperties = {
  display: "grid",
  gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 18rem), 1fr))",
  gap: "var(--mb-space-4)",
  alignItems: "start",
};
const rowStyle: CSSProperties = {
  display: "flex",
  flexWrap: "wrap",
  gap: "var(--mb-space-3)",
  alignItems: "center",
};
const stackStyle: CSSProperties = {
  display: "grid",
  gap: "var(--mb-space-3)",
};

function Group({
  number,
  title,
  children,
}: {
  number: number;
  title: string;
  children: ReactNode;
}) {
  return (
    <section style={stackStyle} aria-labelledby={`kit-group-${String(number)}`}>
      <h2
        id={`kit-group-${String(number)}`}
        className="mb-section-title"
        data-numbered="false"
      >
        {title}
      </h2>
      {children}
    </section>
  );
}

function Specimen({ name, children }: { name: string; children: ReactNode }) {
  return (
    <section className="mb-card" style={stackStyle}>
      <h3 className="mb-type-label">{name}</h3>
      {children}
    </section>
  );
}

function Caption({ children }: { children: ReactNode }) {
  return <span className="mb-type-meta">{children}</span>;
}

/**
 * The buttons as rows of one state each: a primary, a plain and a destructive
 * button side by side, as they sit in a real group, so no row holds more than
 * one primary action.
 */
const BUTTON_STATES = [
  ["rest", undefined],
  ["hover", "hover"],
  ["pressed", "pressed"],
  ["focus", "focus"],
  ["disabled", "disabled"],
] as const;
const BUTTON_KINDS = [
  ["primary", "Download CSV"],
  ["", "Copy link"],
  ["destructive", "Remove filter"],
] as const;
const stateLabelStyle: CSSProperties = { minWidth: "4.5rem" };
const changeLabelStyle: CSSProperties = { minWidth: "7.5rem" };

/**
 * The change in both of the look's styles (K8), each on a labelled row of
 * better, worse and unchanged, the look's own style named.
 */
const OUTCOMES = [
  ["better", "↑ +4.2%"],
  ["worse", "↓ −1.8%"],
  [undefined, "→ 0.0%"],
] as const;

function Changes({ look }: { look: "pill" | "inline" }) {
  return (
    <div style={stackStyle}>
      {(["pill", "inline"] as const).map((style) => (
        <div key={style} style={rowStyle}>
          <span className="mb-type-meta" style={changeLabelStyle}>
            {style === "pill" ? "Pill" : "Inline"}
            {style === look ? ", this look" : ""}
          </span>
          {OUTCOMES.map(([outcome, text]) => (
            <span
              key={text}
              className={style === "pill" ? "mb-change pill" : "mb-change"}
              data-outcome={outcome}
            >
              {text}
            </span>
          ))}
        </div>
      ))}
    </div>
  );
}

/**
 * The tooltip in both of the look's styles (K8), the look's own named: each
 * sets the ground and text `components.tooltip.style` gives the tokens.
 */
const TOOLTIPS = {
  raised: { ground: "var(--mb-surface-raised)", ink: "var(--mb-ink)" },
  inverse: { ground: "var(--mb-ink)", ink: "var(--mb-surface)" },
} as const;

function Tooltips({ look }: { look: keyof typeof TOOLTIPS }) {
  return (
    <div style={stackStyle}>
      {(["raised", "inverse"] as const).map((style) => (
        <div key={style} style={rowStyle}>
          <span className="mb-type-meta" style={changeLabelStyle}>
            {style === "raised" ? "Raised" : "Inverse"}
            {style === look ? ", this look" : ""}
          </span>
          <span
            className="mb-tooltip"
            role="tooltip"
            data-specimen-tooltip={style}
            style={
              {
                "--mb-tooltip-ground": TOOLTIPS[style].ground,
                "--mb-tooltip-ink": TOOLTIPS[style].ink,
              } as CSSProperties
            }
          >
            Net sales, week 48: DKK 301,930
          </span>
        </div>
      ))}
    </div>
  );
}

/**
 * Each line named at its right end, the chart standard's direct labels: the
 * plot leaves a column for them, and each sits at its line's last value.
 */
const TREND_LINES = [
  ["This year", 36],
  ["Plan", 68],
  ["Last year", 100],
] as const;
const trendHeight = "var(--mb-space-8) * 5";
const labelColumn = "5.5rem";
const lineLabelStyle: CSSProperties = {
  position: "absolute",
  right: 0,
  width: `calc(${labelColumn} - var(--mb-space-2))`,
  transform: "translateY(-50%)",
  whiteSpace: "nowrap",
};

function Trend() {
  return (
    <figure
      className="mb-trend"
      data-mb-chart=""
      aria-label="Net sales by week, this year against plan and last year"
      style={{ position: "relative" }}
    >
      <svg
        style={{ width: `calc(100% - ${labelColumn})` }}
        viewBox="0 0 640 160"
        preserveAspectRatio="none"
        role="img"
        aria-label="Net sales by week, this year against plan and last year"
      >
        <line className="gridline" x1="0" y1="40" x2="640" y2="40" />
        <line className="gridline" x1="0" y1="80" x2="640" y2="80" />
        <line className="gridline" x1="0" y1="120" x2="640" y2="120" />
        <line className="mb-trend-baseline" x1="0" y1="159" x2="640" y2="159" />
        <path
          className="area"
          d="M0 112 L160 96 L320 88 L480 64 L640 36 L640 160 L0 160 Z"
        />
        <path
          className="previous"
          d="M0 120 L160 116 L320 108 L480 104 L640 100"
        />
        <path className="plan" d="M0 116 L160 104 L320 92 L480 80 L640 68" />
        <path className="current" d="M0 112 L160 96 L320 88 L480 64 L640 36" />
      </svg>
      {TREND_LINES.map(([name, end]) => (
        <span
          key={name}
          className="mb-type-meta"
          style={{
            ...lineLabelStyle,
            top: `calc(${trendHeight} * ${String(end / 160)})`,
          }}
        >
          {name}
        </span>
      ))}
      <div
        className="mb-trend-axis"
        style={{ width: `calc(100% - ${labelColumn})` }}
      >
        <span>Jan</span>
        <span>Apr</span>
        <span>Jul</span>
        <span>Oct</span>
        <span>Dec</span>
      </div>
      <figcaption className="mb-type-meta">
        Up 14% on last year, ahead of plan since July.
      </figcaption>
    </figure>
  );
}

export function KitSpecimen({
  brand,
  rejected = 0,
}: {
  brand: Brand;
  rejected?: number;
}) {
  const { components } = brand;
  const segmented = components.segmented.style;
  const tileChange =
    components.kpi_tiles.change === "pill" ? "mb-change pill" : "mb-change";
  return (
    <main
      className="mb-pane"
      data-inset={components.page.inset}
      style={sheetStyle}
    >
      <header style={stackStyle}>
        <h1 className="mb-type-title">The kit in {brand.name}'s look</h1>
        <p className="mb-type-body">
          Every component of the design kit with fixed sample text. Each state
          stands beside its rest state.
        </p>
        {rejected > 0 && (
          <p className="mb-error" role="alert" data-specimen="rejected">
            {rejected === 1
              ? "1 state rule of the kit could not be drawn."
              : `${String(rejected)} state rules of the kit could not be drawn.`}
          </p>
        )}
      </header>

      <Group number={1} title="Figures">
        <div className="mb-glow">
          <p className="mb-glow-label">Net sales, 2026</p>
          <p className="mb-glow-value">DKK 8,420,000</p>
          <p className="mb-change" data-outcome="better">
            ↑ +14.2%
          </p>
        </div>
        <div className="mb-kpi-row" data-layout={components.kpi_tiles.layout}>
          <div className="mb-kpi">
            <p className="mb-kpi-label">Net sales</p>
            <p className="mb-kpi-value">DKK 1,204,330</p>
            <p className={tileChange} data-outcome="better">
              ↑ +4.2%
            </p>
          </div>
          <div className="mb-kpi">
            <p className="mb-kpi-label">Orders</p>
            <p className="mb-kpi-value">18,240</p>
            <p className={tileChange} data-outcome="worse">
              ↓ −1.8%
            </p>
          </div>
          <div className="mb-kpi">
            <p className="mb-kpi-label">Average order</p>
            <p className="mb-kpi-value">DKK 66</p>
            <p className={tileChange}>→ 0.0%</p>
          </div>
        </div>
        <div style={gridStyle}>
          <Specimen name="Change">
            <Changes look={components.kpi_tiles.change} />
          </Specimen>
          <Specimen name="Trend">
            <Trend />
          </Specimen>
        </div>
      </Group>

      <Group number={2} title="Containers">
        <div style={gridStyle}>
          <Specimen name="Card">
            <p className="mb-type-body">
              One subject per card, its title inside it.
            </p>
          </Specimen>
          <Specimen name="Panel">
            <div className="mb-panel">
              <p className="mb-type-body">Figures exclude test orders.</p>
            </div>
          </Specimen>
          <Specimen name="Notice">
            <p className="mb-notice" role="note">
              <strong>Not final.</strong> November closes on 5 December.
            </p>
          </Specimen>
          <Specimen name="Status">
            <p className="mb-type-body">
              <span className="mb-status" data-status="better">
                Healthy
              </span>{" "}
              <span className="mb-status" data-status="warning">
                Watch
              </span>{" "}
              <span className="mb-status" data-status="worse">
                At risk
              </span>
            </p>
          </Specimen>
        </div>
      </Group>

      <Group number={3} title="Rows">
        <Specimen name="Table">
          <div className="mb-table">
            <table>
              <thead>
                <tr>
                  <th>Channel</th>
                  <th className="mb-table-num">
                    <span className="mb-metric-name">Net sales</span>
                  </th>
                  <th className="mb-table-num">Orders</th>
                </tr>
              </thead>
              <tbody>
                <tr>
                  <td>Web</td>
                  <td className="mb-table-num" data-label="Net sales">
                    812,400
                  </td>
                  <td className="mb-table-num" data-label="Orders">
                    12,310
                  </td>
                </tr>
                <tr data-specimen-state="hover">
                  <td>Stores (hover)</td>
                  <td className="mb-table-num" data-label="Net sales">
                    301,930
                  </td>
                  <td className="mb-table-num" data-label="Orders">
                    4,620
                  </td>
                </tr>
                <tr>
                  <td>Marketplaces</td>
                  <td className="mb-table-num" data-label="Net sales">
                    90,000
                  </td>
                  <td className="mb-table-num" data-label="Orders">
                    1,310
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </Specimen>
      </Group>

      <Group number={4} title="Actions">
        <div style={gridStyle}>
          <Specimen name="Buttons">
            <div style={stackStyle} data-specimen="button-states">
              {BUTTON_STATES.map(([label, state]) => (
                <div
                  key={label}
                  style={rowStyle}
                  role="group"
                  aria-label={label}
                >
                  <span className="mb-type-meta" style={stateLabelStyle}>
                    {label}
                  </span>
                  {BUTTON_KINDS.map(([kind, text]) => (
                    <button
                      key={kind}
                      className={`mb-button${kind ? ` ${kind}` : ""}`}
                      type="button"
                      tabIndex={-1}
                      disabled={state === "disabled"}
                      data-specimen-state={
                        state === "disabled" ? undefined : state
                      }
                    >
                      {text}
                    </button>
                  ))}
                </div>
              ))}
            </div>
          </Specimen>
          <Specimen name="Segmented">
            <div style={stackStyle}>
              <div
                className="mb-segmented"
                data-style={segmented}
                role="group"
                aria-label="Period"
              >
                <button type="button" tabIndex={-1} aria-pressed="true">
                  Week
                </button>
                <button
                  type="button"
                  tabIndex={-1}
                  aria-pressed="false"
                  data-specimen-state="hover"
                >
                  Month
                </button>
                <button
                  type="button"
                  tabIndex={-1}
                  aria-pressed="false"
                  data-specimen-state="pressed"
                >
                  Quarter
                </button>
                <button
                  type="button"
                  tabIndex={-1}
                  aria-pressed="false"
                  data-specimen-state="focus"
                >
                  Year
                </button>
                <button
                  type="button"
                  tabIndex={-1}
                  aria-pressed="false"
                  disabled
                >
                  All
                </button>
              </div>
              <Caption>selected, hover, pressed, focus, disabled</Caption>
            </div>
          </Specimen>
        </div>
      </Group>

      <Group number={5} title="Floating">
        <div style={gridStyle}>
          <Specimen name="Tooltip">
            <Tooltips look={components.tooltip.style} />
          </Specimen>
          <Specimen name="Menu">
            <div className="mb-menu" role="menu" aria-label="Report">
              <div role="menuitem" tabIndex={-1}>
                Copy link
              </div>
              <div role="menuitem" tabIndex={-1}>
                Download CSV
              </div>
              <div role="menuitem" tabIndex={-1}>
                Open in a new tab
              </div>
            </div>
          </Specimen>
        </div>
      </Group>

      <Group number={6} title="Block states">
        <div style={gridStyle}>
          <Specimen name="Empty">
            <div className="mb-empty">
              <p>No orders from marketplaces in November.</p>
              <button className="mb-button" type="button" tabIndex={-1}>
                Show the last 12 months
              </button>
            </div>
          </Specimen>
          <Specimen name="Error">
            <div className="mb-error">
              <p>Net sales did not load. Ask again in a minute.</p>
              <code>query_timeout: the engine stopped after 30 s</code>
            </div>
          </Specimen>
          <Specimen name="Loading">
            <div style={stackStyle} role="status" aria-label="Loading">
              <span className="mb-loading" />
              <span className="mb-loading" />
            </div>
          </Specimen>
        </div>
      </Group>

      <Group number={7} title="Text">
        <div style={gridStyle}>
          <Specimen name="Section title">
            <h2 className="mb-section-title" data-numbered="false">
              Web carried the month
            </h2>
          </Specimen>
          <Specimen name="Text styles">
            <div style={stackStyle}>
              <p className="mb-type-display">8.4m</p>
              <p className="mb-type-title">Sales held up</p>
              <p className="mb-type-heading">Orders by week</p>
              <p className="mb-type-body">
                Net sales rose in every channel but marketplaces.
              </p>
              <p className="mb-type-ui">Last 12 months</p>
              <p className="mb-type-meta">Updated 5 December</p>
              <span className="mb-type-label">Net sales</span>
            </div>
          </Specimen>
          <Specimen name="Chart text">
            <svg
              role="img"
              aria-label="Online store orders in December 2026, 18,240"
              width="100%"
              height="7rem"
            >
              <text className="mb-chart-headline" y="18%">
                Orders by month
              </text>
              <text className="mb-chart-value" y="46%">
                18,240
              </text>
              <text className="mb-chart-label" y="66%">
                Online store
              </text>
              <text className="mb-chart-axis" y="91%">
                Dec 2026
              </text>
            </svg>
          </Specimen>
        </div>
      </Group>
    </main>
  );
}

/** The specimen page: the brand first, then the sheet, then the marker. */
export function KitSpecimenPage() {
  const brand = useQuery(brandQuery);
  const [rejected, setRejected] = useState(0);
  useEffect(() => {
    const sheet = new CSSStyleSheet();
    // A rule this browser cannot parse once rewritten draws no state, so the
    // page settles as failed and shows how many.
    setRejected(
      insertStateRules(sheet, stateRules(Array.from(document.styleSheets))),
    );
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
    return () => {
      document.adoptedStyleSheets = document.adoptedStyleSheets.filter(
        (each) => each !== sheet,
      );
    };
  }, []);
  useEffect(() => {
    if (brand.isError || rejected > 0) {
      document.body.setAttribute("data-page-settled", "failed");
      return;
    }
    if (!brand.isSuccess) return;
    let stopped = false;
    void document.fonts.ready.then(() =>
      requestAnimationFrame(() =>
        requestAnimationFrame(() => {
          if (!stopped)
            document.body.setAttribute("data-page-settled", "passed");
        }),
      ),
    );
    return () => {
      stopped = true;
    };
  }, [brand.isError, brand.isSuccess, rejected]);
  if (brand.isError) return <p className="mb-error">The brand did not load.</p>;
  if (!brand.isSuccess) return null;
  return <KitSpecimen brand={brand.data} rejected={rejected} />;
}
