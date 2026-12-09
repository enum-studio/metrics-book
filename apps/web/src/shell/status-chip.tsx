import type { FormatStatus } from "@metrics-book/charts";
import type { ReactNode } from "react";

/**
 * A formatted value as the kit's status chip (`mb-status`, packages/kit), in
 * its format section's status, or as it is when the section names none
 * (docs/specs/2026-12-09-conditional-formats.md).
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
    <span data-status={status} className="mb-status">
      {children}
    </span>
  );
}
