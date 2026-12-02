import { Bot, Mail, Activity, Users, type LucideIcon } from "lucide-react";
import type { ResourceUsage } from "../api/usage";

export const number = (value: number) =>
  new Intl.NumberFormat("en-GB").format(value);

type Door = keyof ResourceUsage["doors"];
/** The doors a read comes through, in the order they are listed. */
export const DOORS: readonly { key: Door; label: string; Icon: LucideIcon }[] =
  [
    { key: "web", label: "In the app", Icon: Users },
    { key: "mcp", label: "Agents through MCP", Icon: Bot },
    { key: "api", label: "API and mb", Icon: Activity },
    { key: "report", label: "Report emails", Icon: Mail },
    { key: "sync", label: "Syncs", Icon: Activity },
  ];

/** A bar as long as `share` of its track, drawn in the SVG so no inline style is needed. */
export function Meter({ share }: { share: number }) {
  return (
    <svg className="u-meter" aria-hidden="true" preserveAspectRatio="none">
      <rect className="u-meter-track" width="100%" height="100%" rx="3" />
      <rect
        className="u-meter-fill"
        width={`${String(Math.round(Math.min(1, Math.max(0, share)) * 100))}%`}
        height="100%"
        rx="3"
      />
    </svg>
  );
}

/** Reads per week, oldest first; the last bar is this week. */
export function WeekBars({ weeks }: { weeks: readonly number[] }) {
  const most = Math.max(1, ...weeks);
  const width = 260;
  const height = 54;
  const step = width / Math.max(1, weeks.length);
  return (
    <svg
      className="u-bars"
      viewBox={`0 0 ${String(width)} ${String(height)}`}
      preserveAspectRatio="none"
      role="img"
      aria-label={`Reads per week, last ${String(weeks.length)} weeks, from ${String(weeks[0] ?? 0)} to ${String(weeks.at(-1) ?? 0)}`}
    >
      {weeks.map((value, index) => {
        const bar = (value / most) * (height - 2);
        return (
          <rect
            key={String(index)}
            className={index === weeks.length - 1 ? "u-bar u-now" : "u-bar"}
            x={index * step + 1}
            y={height - bar}
            width={step - 2}
            height={bar}
            rx="1.5"
          />
        );
      })}
    </svg>
  );
}
