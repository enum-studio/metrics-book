import { Link } from "@tanstack/react-router";
import { Activity, ArrowUpRight, Target, TrendingDown } from "lucide-react";
import { useId } from "react";
import {
  ALERT_RULE_STARTERS,
  type AlertRuleStarter,
} from "./alert-rule-starters";
import "./alert-starter-list.css";

const ICONS = {
  metric_drop: TrendingDown,
  above_threshold: Target,
  outside_expected_range: Activity,
};

export function AlertStarterList({
  metric,
  selected,
}: {
  metric?: string;
  selected?: AlertRuleStarter;
}) {
  const headingId = useId();
  return (
    <section className="alert-starter-list" aria-labelledby={headingId}>
      <header className="alert-starter-heading">
        <h2 id={headingId} className="section-title">
          Alert templates
        </h2>
        <p className="text-ink-secondary">Start with a common trigger.</p>
      </header>
      <ul>
        {ALERT_RULE_STARTERS.map(({ id, title, description }) => {
          const Icon = ICONS[id];
          return (
            <li key={id}>
              <Link
                className="alert-starter-link"
                to="/settings/alerts"
                hash="draft-alert"
                search={{ ...(metric && { metric }), starter: id }}
                aria-current={selected === id ? "true" : undefined}
              >
                <Icon
                  size={16}
                  className="alert-starter-icon"
                  aria-hidden="true"
                />
                <span className="alert-starter-label">
                  <strong>{title}</strong>
                  <span className="text-ink-secondary">{description}</span>
                </span>
                <ArrowUpRight
                  size={15}
                  className="alert-starter-arrow"
                  aria-hidden="true"
                />
              </Link>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
