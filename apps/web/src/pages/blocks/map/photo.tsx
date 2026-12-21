import { useEffect, useRef, useState, type ReactNode } from "react";

/** Each point's photo by its key, as the warehouse holds it: a small image as a `data:` text. */
export type Photos = ReadonlyMap<string, string>;

const IMAGE = /^data:(image\/(?:webp|png|jpeg));base64,([A-Za-z0-9+/]+=*)$/u;
/** The longest text read as a photo: a list draws thumbnails, not originals. */
const LONGEST = 200_000;

/** The bytes a photo's text holds, or null for anything that is not a small image. */
export function photoBytes(source: string): Blob | null {
  if (source.length > LONGEST) return null;
  const [, type, body] = IMAGE.exec(source) ?? [];
  if (type === undefined || body === undefined) return null;
  try {
    return new Blob(
      [Uint8Array.from(atob(body), (letter) => letter.charCodeAt(0))],
      { type },
    );
  } catch {
    return null;
  }
}

/**
 * A place's photo, or its category's pictogram where it has none. The photo is
 * decoded onto a canvas, so the app's CSP need not allow `data:` images.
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
  const canvas = useRef<HTMLCanvasElement>(null);
  const [drawn, setDrawn] = useState<string>();
  useEffect(() => {
    const bytes = source === undefined ? null : photoBytes(source);
    if (bytes === null) return;
    let left = false;
    createImageBitmap(bytes).then(
      (image) => {
        const element = canvas.current;
        if (!left && element !== null) {
          element.width = image.width;
          element.height = image.height;
          element.getContext("2d")?.drawImage(image, 0, 0);
          setDrawn(source);
        }
        image.close();
      },
      () => undefined,
    );
    return () => {
      left = true;
    };
  }, [source]);
  const shown = source !== undefined && drawn === source;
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
