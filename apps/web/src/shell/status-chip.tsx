import type { FormatStatus } from "@metrics-book/charts";
import type { ReactNode } from "react";

// The kit's status colours: each status's soft token as the ground, the
// status token as the ink (docs/specs/2026-12-09-conditional-formats.md).
const LOOK: Record<FormatStatus, string> = {
  better: "bg-better-soft text-better",
  warning: "bg-warning-soft text-warning",
  worse: "bg-worse-soft text-worse",
};

/**
 * A formatted value as its format section's status chip, or as it is when the
 * section names no status.
 */
export function StatusChip({
  status,
  children,
}: {
  status: FormatStatus | null;
  children: ReactNode;
}) {
  if (status === null) return children;
  return (
    <span
      data-status={status}
      className={`inline-flex max-w-full items-center rounded-chip px-2 font-medium ${LOOK[status]}`}
    >
      {children}
    </span>
  );
}
