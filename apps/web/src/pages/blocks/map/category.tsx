import { ICON_PATHS } from "../../../charts/city/icons";
import { categoryIcon } from "../../../charts/city/kinds";

/** A category's pictogram in the line style of the app's icons. */
export function CategoryIcon({
  category,
  size = 16,
}: {
  category: string | null;
  size?: number;
}) {
  return (
    <svg
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {ICON_PATHS[categoryIcon(category)].map((path) => (
        <path key={path} d={path} />
      ))}
    </svg>
  );
}

/** Gives an element its category's colour; a `style` attribute would need the CSP's leave. */
export const tint =
  (colour: string | undefined) => (element: HTMLElement | null) => {
    element?.style.setProperty("--kind", colour ?? "var(--mb-accent)");
  };
