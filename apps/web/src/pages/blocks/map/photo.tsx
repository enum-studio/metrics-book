import type { ReactNode } from "react";
import { usePhoto } from "../../photo";

/** Each point's photo by its key, as the warehouse holds it: a small image as a `data:` text. */
export type Photos = ReadonlyMap<string, string>;

/**
 * A place's photo, or its category's pictogram where it has none.
 */
export function Photo({
  source,
  small = false,
  colour,
  children,
}: {
  source: string | undefined;
  /** Only ever a pictogram, on a map whose places have no photos. */
  small?: boolean;
  colour: string | undefined;
  children: ReactNode;
}) {
  const { canvas, shown } = usePhoto(source);
  return (
    <span
      className="city-photo"
      data-small={small ? "" : undefined}
      aria-hidden="true"
      ref={(element) => {
        element?.style.setProperty("--kind", colour ?? "var(--mb-accent)");
      }}
    >
      <canvas ref={canvas} hidden={!shown} />
      {!shown && children}
    </span>
  );
}
