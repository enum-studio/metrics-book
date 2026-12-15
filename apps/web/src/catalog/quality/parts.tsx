import type { ReactNode } from "react";
import type { QualityWho } from "../../url-state";
import { BAND_WORDS, WHO_WORDS, type Band } from "./queries";
import "./quality.css";

const RADIUS = 30;
const AROUND = 2 * Math.PI * RADIUS;

/** The score in a ring, its band in words under the number. */
export function ScoreRing({ score, band }: { score: number; band: Band }) {
  const filled = (Math.max(0, Math.min(100, score)) / 100) * AROUND;
  return (
    <div className={`quality-ring quality-${band}`} data-band={band}>
      <svg viewBox="0 0 72 72" aria-hidden="true">
        <circle className="quality-ring-track" cx="36" cy="36" r={RADIUS} />
        <circle
          className="quality-ring-fill"
          cx="36"
          cy="36"
          r={RADIUS}
          strokeDasharray={`${String(filled)} ${String(AROUND)}`}
          transform="rotate(-90 36 36)"
        />
      </svg>
      <span className="quality-ring-text">
        <strong className="text-title tabular-nums">{Math.round(score)}</strong>
        <span className="text-meta text-ink-secondary">{BAND_WORDS[band]}</span>
      </span>
    </div>
  );
}

/**
 * A share of its points as a bar; the numbers beside it say the same in words.
 * A full bar is drawn quieter, so the eye goes to the ones with points missing.
 */
export function Bar({ value, max }: { value: number; max: number }) {
  const share = max > 0 ? Math.max(0, Math.min(1, value / max)) : 0;
  return (
    <svg
      className="quality-bar"
      data-full={share === 1 ? "" : undefined}
      aria-hidden="true"
    >
      <rect className="quality-bar-track" width="100%" height="100%" />
      <rect
        className="quality-bar-fill"
        width={`${String(share * 100)}%`}
        height="100%"
      />
    </svg>
  );
}

/** Who fixes a check, named; the sentence behind it on hover. */
export function Who({ who }: { who: QualityWho }) {
  return (
    <span className="badge whitespace-nowrap" title={WHO_WORDS[who].how}>
      {WHO_WORDS[who].name}
    </span>
  );
}

/** A box of its own on a quality screen, titled. */
export function Card({
  title,
  note,
  action,
  children,
}: {
  title: ReactNode;
  note?: ReactNode;
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="panel min-w-0 space-y-3">
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-2">
        <div className="flex flex-wrap items-baseline gap-x-3">
          <h2 className="section-title">{title}</h2>
          {note !== undefined && (
            <span className="text-meta text-ink-muted">{note}</span>
          )}
        </div>
        {action}
      </div>
      {children}
    </section>
  );
}
