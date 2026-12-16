import { Bell, Hash, Mail } from "lucide-react";
import type { ReactNode } from "react";
import { Hint } from "../shell/hint";
import { sentence } from "../shell/text";

const CHANNELS: Partial<Record<string, { icon: typeof Bell; label: string }>> =
  {
    inbox: { icon: Bell, label: "In app" },
    email: { icon: Mail, label: "Email" },
    slack: { icon: Hash, label: "Slack" },
  };

/** How an alert reaches the reader: one icon a channel, or that it is muted. */
function Channels({ channels }: { channels: readonly string[] }) {
  if (channels.length === 0)
    return <span className="text-meta text-ink-muted">Muted</span>;
  return (
    <span className="inline-flex gap-2 text-ink-muted">
      {channels.map((channel) => {
        const known = CHANNELS[channel];
        const label = known?.label ?? sentence(channel);
        const Icon = known?.icon ?? Bell;
        return (
          <span key={channel} title={label}>
            <Icon size={14} strokeWidth={1.8} aria-hidden="true" />
            <span className="sr-only">{label}</span>
          </span>
        );
      })}
    </span>
  );
}

/** A group of alerts with one owner: the reader, a team or the project. */
export function AlertGroup({
  title,
  label = title,
  hint,
  children,
}: {
  title: string;
  /** The section's name, when it is not the title. */
  label?: string;
  /** Who gets these and who can change them. */
  hint?: string;
  children: ReactNode;
}) {
  return (
    <section aria-label={label} className="grid min-w-0 gap-2">
      <div className="flex items-center gap-1.5 px-1">
        <h2 className="section-title text-ink-secondary">{title}</h2>
        {hint !== undefined && <Hint about={title}>{hint}</Hint>}
      </div>
      <ul className="min-w-0 divide-y divide-border overflow-hidden rounded-card border border-border bg-surface">
        {children}
      </ul>
    </section>
  );
}

/**
 * One alert: what it watches, who it reaches and how, what can be done with it
 * and whether the reader gets it. A card per alert until the columns fit.
 */
export function AlertRow({
  title,
  titleName,
  detail,
  meta,
  mark,
  reaches,
  channels,
  actions,
  notify,
  quiet = false,
  children,
}: {
  title: ReactNode;
  /** The exact name, where the title reads it as words. */
  titleName?: string;
  detail?: ReactNode;
  meta?: ReactNode;
  /** The initials or icon of whoever it reaches. */
  mark: ReactNode;
  reaches: ReactNode;
  /** Left out where the screen cannot tell that it reaches the reader. */
  channels?: readonly string[];
  actions?: ReactNode;
  notify: {
    label: string;
    checked: boolean;
    disabled?: boolean;
    onChange: () => void;
  };
  /** Paused or muted: drawn back, still readable. */
  quiet?: boolean;
  /** What opens under the row, such as its editor. */
  children?: ReactNode;
}) {
  const tone = quiet ? "text-ink-muted" : "text-ink";
  return (
    <li className="grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-6 gap-y-3 px-4 py-4 sm:px-5 xl:grid-cols-[minmax(0,1fr)_15rem_8rem_2.25rem]">
      <div className="min-w-0 wrap-anywhere">
        <h3 className={`font-semibold ${tone}`} title={titleName}>
          {title}
        </h3>
        {detail !== undefined && <p className="text-ink-secondary">{detail}</p>}
        {meta !== undefined && (
          <p className="text-meta text-ink-muted">{meta}</p>
        )}
      </div>
      <div className="self-start justify-self-end xl:order-last xl:self-center">
        <input
          type="checkbox"
          role="switch"
          className="switch"
          aria-label={notify.label}
          checked={notify.checked}
          disabled={notify.disabled}
          onChange={notify.onChange}
        />
      </div>
      <div
        className={`flex min-w-0 items-center gap-3 xl:col-span-1 ${actions === undefined ? "col-span-2" : ""}`}
      >
        <span
          aria-hidden="true"
          className="grid size-8 shrink-0 place-items-center rounded-full bg-accent-soft text-meta font-semibold text-accent"
        >
          {mark}
        </span>
        <span className="grid min-w-0">
          <span className={`wrap-anywhere ${tone}`}>{reaches}</span>
          {channels && <Channels channels={channels} />}
        </span>
      </div>
      <div
        className={`flex-wrap items-center justify-end gap-2 ${actions === undefined ? "hidden xl:flex" : "flex"}`}
      >
        {actions}
      </div>
      {children !== undefined && children !== false && (
        <div className="col-span-full min-w-0 xl:order-last">{children}</div>
      )}
    </li>
  );
}
