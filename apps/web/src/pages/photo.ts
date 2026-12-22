import { useEffect, useRef, useState } from "react";

/*
 * A photo the warehouse holds as text: a small image as a `data:` text, such as
 * a map's `image` or a page header's.
 */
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
 * Draws a photo's text onto a canvas, so the app's CSP need not allow `data:`
 * images. `shown` once it stands there, `failed` when the text is no image.
 */
export function usePhoto(source: string | undefined) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [settled, setSettled] = useState<{ source: string; drawn: boolean }>();
  useEffect(() => {
    if (source === undefined) return;
    let left = false;
    const settle = (drawn: boolean) => {
      if (!left) setSettled({ source, drawn });
    };
    const bytes = photoBytes(source);
    (bytes === null
      ? Promise.reject(new Error("Not an image"))
      : createImageBitmap(bytes)
    ).then(
      (image) => {
        const element = canvas.current;
        if (!left && element !== null) {
          element.width = image.width;
          element.height = image.height;
          element.getContext("2d")?.drawImage(image, 0, 0);
          settle(true);
        }
        image.close();
      },
      () => {
        settle(false);
      },
    );
    return () => {
      left = true;
    };
  }, [source]);
  const now = settled?.source === source ? settled : undefined;
  return {
    canvas,
    shown: now?.drawn === true,
    failed: now?.drawn === false,
  };
}
