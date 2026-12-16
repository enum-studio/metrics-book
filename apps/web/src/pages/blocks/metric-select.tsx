import type { ComponentProps } from "react";
import { Explained, type Meaning } from "../../shell/explained";
import { Select } from "../../shell/page";

/**
 * A labelled menu of metrics. An option cannot say what it means, so the
 * label does, for the metric that is picked.
 */
export function MetricSelect({
  label,
  meaning,
  labelClass,
  ...select
}: {
  label: string;
  meaning: Meaning | undefined;
  labelClass?: string;
} & ComponentProps<typeof Select>) {
  return (
    <div className={labelClass}>
      <Explained alone meaning={meaning}>
        {label}
      </Explained>
      <Select {...select} aria-label={label} />
    </div>
  );
}
