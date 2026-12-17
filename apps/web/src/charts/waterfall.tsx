import type { WaterfallPlot } from "@metrics-book/charts/waterfall";

export type WaterfallBar = {
  label: string;
  amount: string;
  tone: "better" | "worse" | undefined;
  total: boolean;
};

/** Each SVG occupies one equal-width column and uses the same vertical scale.
 * HTML labels keep their kit font size when the container changes width. */
export function WaterfallChart({
  domain,
  bars,
  baseline,
  active,
  hover,
  focus,
}: {
  domain: WaterfallPlot;
  bars: WaterfallBar[];
  baseline: string;
  active: number | null;
  hover: (index: number | null) => void;
  focus: (index: number | null) => void;
}) {
  const y = (value: number) =>
    100 - 100 * ((value - domain.low) / (domain.high - domain.low));
  return (
    <div
      className="mb-waterfall-chart"
      role="group"
      aria-label="Waterfall chart"
    >
      <div className="mb-waterfall-bars">
        {domain.bars.map(({ from, to }, index) => {
          const bar = bars[index];
          if (!bar) return null;
          const top = y(Math.max(from, to));
          const connector = (value: number, start: string, end: string) => (
            <line
              x1={start}
              x2={end}
              y1={`${String(y(value))}%`}
              y2={`${String(y(value))}%`}
            />
          );
          return (
            <div
              key={index}
              className="mb-waterfall-slot"
              tabIndex={0}
              role="img"
              aria-label={`${bar.label}, ${bar.amount}`}
              data-bar=""
              data-active={active === index || undefined}
              data-tone={bar.tone}
              data-total={bar.total || undefined}
              onMouseEnter={() => {
                hover(index);
              }}
              onMouseLeave={() => {
                hover(null);
              }}
              onFocus={() => {
                focus(index);
              }}
              onBlur={() => {
                focus(null);
              }}
            >
              <svg width="100%" aria-hidden="true">
                {connector(domain.baseline, "0%", "100%")}
                {index > 0 && connector(bar.total ? to : from, "0%", "50%")}
                {index + 1 < bars.length && connector(to, "50%", "100%")}
                <rect
                  x="20%"
                  y={`${String(top)}%`}
                  width="60%"
                  height={`${String(Math.abs(y(from) - y(to)))}%`}
                />
                <foreignObject
                  x="0"
                  y={`${String(top)}%`}
                  width="100%"
                  height="1.75em"
                >
                  <span className="mb-waterfall-amount" title={bar.amount}>
                    {bar.amount}
                  </span>
                </foreignObject>
              </svg>
              <span className="mb-waterfall-label">{bar.label}</span>
            </div>
          );
        })}
      </div>
      {domain.baseline !== 0 && (
        <p className="mb-waterfall-baseline">Axis starts at {baseline}</p>
      )}
    </div>
  );
}
