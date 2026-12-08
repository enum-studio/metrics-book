import { useQuery } from "@tanstack/react-query";
import { useEffect, type CSSProperties, type ReactNode } from "react";
import { brandQuery, type Brand } from "../shell/brand";

/**
 * The kit specimen (design kit, K7), served at /kit-preview by the page
 * preview's build and shot by `mb kit preview --specimen`. It draws every K3
 * component of packages/kit/kit.css in the project's look, with fixed sample
 * text and no data: it reads the public brand.json, look.css and palette.css
 * and calls no data route. Each state the kit draws stands beside its rest
 * state, from the kit's own rules (`stateRules`), so a still image shows them.
 */

const STATES: ReadonlyArray<[RegExp, string]> = [
  [/:hover\b/g, '[data-specimen-state~="hover"]'],
  [/:active\b/g, '[data-specimen-state~="pressed"]'],
  [/:focus-visible\b/g, '[data-specimen-state~="focus"]'],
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

function State({ label, children }: { label: string; children: ReactNode }) {
  return (
    <span
      style={{
        display: "grid",
        gap: "var(--mb-space-1)",
        justifyItems: "start",
      }}
    >
      {children}
      <Caption>{label}</Caption>
    </span>
  );
}

const STATE_LABELS = [
  ["rest", undefined],
  ["hover", "hover"],
  ["pressed", "pressed"],
  ["focus", "focus"],
] as const;

function Trend() {
  return (
    <figure className="mb-trend" data-mb-chart="">
      <svg
        viewBox="0 0 640 160"
        preserveAspectRatio="none"
        role="img"
        aria-label="Net sales by week, this year against last year"
      >
        <line className="gridline" x1="0" y1="40" x2="640" y2="40" />
        <line className="gridline" x1="0" y1="80" x2="640" y2="80" />
        <line className="gridline" x1="0" y1="120" x2="640" y2="120" />
        <line className="mb-trend-baseline" x1="0" y1="159" x2="640" y2="159" />
        <path
          className="area"
          d="M0 112 L160 96 L320 88 L480 64 L640 44 L640 160 L0 160 Z"
        />
        <path
          className="previous"
          d="M0 120 L160 112 L320 104 L480 96 L640 84"
        />
        <path className="plan" d="M0 116 L160 104 L320 92 L480 80 L640 68" />
        <path className="current" d="M0 112 L160 96 L320 88 L480 64 L640 44" />
      </svg>
      <div className="mb-trend-axis">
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

export function KitSpecimen({ brand }: { brand: Brand }) {
  const { components } = brand;
  const segmented = components.segmented.style;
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
            <p className="mb-change" data-outcome="better">
              ↑ +4.2%
            </p>
          </div>
          <div className="mb-kpi">
            <p className="mb-kpi-label">Orders</p>
            <p className="mb-kpi-value">18,240</p>
            <p className="mb-change" data-outcome="worse">
              ↓ −1.8%
            </p>
          </div>
          <div className="mb-kpi">
            <p className="mb-kpi-label">Average order</p>
            <p className="mb-kpi-value">DKK 66</p>
            <p className="mb-change">→ 0.0%</p>
          </div>
        </div>
        <div style={gridStyle}>
          <Specimen name="Change">
            <div style={rowStyle}>
              <span className="mb-change" data-outcome="better">
                ↑ +4.2%
              </span>
              <span className="mb-change" data-outcome="worse">
                ↓ −1.8%
              </span>
              <span className="mb-change">→ 0.0%</span>
            </div>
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
        </div>
      </Group>

      <Group number={3} title="Rows">
        <Specimen name="Table">
          <div className="mb-table">
            <table>
              <thead>
                <tr>
                  <th>Channel</th>
                  <th className="mb-table-num">Net sales</th>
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
          <Specimen name="Primary button">
            <div style={rowStyle}>
              {STATE_LABELS.map(([label, state]) => (
                <State key={label} label={label}>
                  <button
                    className="mb-button primary"
                    type="button"
                    tabIndex={-1}
                    data-specimen-state={state}
                  >
                    Download CSV
                  </button>
                </State>
              ))}
            </div>
          </Specimen>
          <Specimen name="Button">
            <div style={rowStyle}>
              {STATE_LABELS.map(([label, state]) => (
                <State key={label} label={label}>
                  <button
                    className="mb-button"
                    type="button"
                    tabIndex={-1}
                    data-specimen-state={state}
                  >
                    Copy link
                  </button>
                </State>
              ))}
              <State label="disabled">
                <button className="mb-button" type="button" disabled>
                  Copy link
                </button>
              </State>
            </div>
          </Specimen>
          <Specimen name="Destructive button">
            <div style={rowStyle}>
              <State label="rest">
                <button
                  className="mb-button destructive"
                  type="button"
                  tabIndex={-1}
                >
                  Remove filter
                </button>
              </State>
              <State label="hover">
                <button
                  className="mb-button destructive"
                  type="button"
                  tabIndex={-1}
                  data-specimen-state="hover"
                >
                  Remove filter
                </button>
              </State>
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
                  data-specimen-state="focus"
                >
                  Year
                </button>
              </div>
              <Caption>selected, hover, focus</Caption>
            </div>
          </Specimen>
        </div>
      </Group>

      <Group number={5} title="Text">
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
              <p className="mb-type-label">Net sales</p>
            </div>
          </Specimen>
        </div>
      </Group>
    </main>
  );
}

/** The specimen page: the brand first, then the sheet, then the marker. */
export function KitSpecimenPage() {
  const brand = useQuery(brandQuery);
  useEffect(() => {
    const sheet = new CSSStyleSheet();
    for (const rule of stateRules(Array.from(document.styleSheets)))
      sheet.insertRule(rule, sheet.cssRules.length);
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
    return () => {
      document.adoptedStyleSheets = document.adoptedStyleSheets.filter(
        (each) => each !== sheet,
      );
    };
  }, []);
  useEffect(() => {
    if (brand.isError) {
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
  }, [brand.isError, brand.isSuccess]);
  if (brand.isError) return <p className="mb-error">The brand did not load.</p>;
  if (!brand.isSuccess) return null;
  return <KitSpecimen brand={brand.data} />;
}
