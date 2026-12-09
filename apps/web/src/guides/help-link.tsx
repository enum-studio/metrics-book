import { Link } from "@tanstack/react-router";
import { CircleHelp } from "lucide-react";
import { guideForScreen, useGuidesPlace } from "./place";

export const HELP_LABEL = "Help for this page";

/** Beside a header's buttons: an icon only, a thumb's size on touch. */
export const HELP_BUTTON =
  "mb-button px-2 pointer-coarse:min-h-(--tap) pointer-coarse:min-w-(--tap) pointer-coarse:justify-center";

/**
 * "Help for this page": an icon button opening the guide whose `screens`
 * name the route. A screen no guide explains shows no button, and neither
 * does a guide itself.
 */
export function HelpLink({
  className,
  size = 16,
}: {
  className: string;
  size?: number;
}) {
  const { sections, addresses, path } = useGuidesPlace();
  const guide = guideForScreen(sections, path, addresses);
  if (guide === undefined) return null;
  return (
    <Link
      to="/pages/$"
      params={{ _splat: guide.path }}
      data-help-link={guide.path}
      aria-label={HELP_LABEL}
      title={HELP_LABEL}
      className={className}
    >
      <CircleHelp size={size} strokeWidth={1.75} aria-hidden="true" />
    </Link>
  );
}
