import type { StyleImageMetadata } from "maplibre-gl";
import { BLACK, faded } from "./colours";
import { ICON_PATHS, type IconName } from "./icons";

/** Canvas pixels per CSS px: sharp on a retina screen and in a printed page. */
const SCALE = 2;

type Drawn = { data: ImageData; options: Partial<StyleImageMetadata> };

function canvas(width: number, height: number) {
  const element = document.createElement("canvas");
  element.width = width * SCALE;
  element.height = height * SCALE;
  const context = element.getContext("2d", { willReadFrequently: true });
  if (context === null) throw new Error("This browser draws no canvas.");
  context.scale(SCALE, SCALE);
  return {
    context,
    read: () => context.getImageData(0, 0, element.width, element.height),
  };
}

function glyph(
  context: CanvasRenderingContext2D,
  icon: IconName,
  x: number,
  y: number,
  size: number,
  colour: string,
) {
  context.save();
  context.translate(x - size / 2, y - size / 2);
  context.scale(size / 24, size / 24);
  context.strokeStyle = colour;
  context.lineWidth = 2.2;
  context.lineCap = "round";
  context.lineJoin = "round";
  for (const path of ICON_PATHS[icon]) context.stroke(new Path2D(path));
  context.restore();
}

/** A landmark of the map itself: a small quiet disc with its pictogram. */
function landmark(icon: IconName, fill: string, ink: string, edge: string) {
  const { context, read } = canvas(20, 20);
  context.beginPath();
  context.arc(10, 10, 9, 0, Math.PI * 2);
  context.fillStyle = edge;
  context.fill();
  context.beginPath();
  context.arc(10, 10, 8, 0, Math.PI * 2);
  context.fillStyle = fill;
  context.fill();
  glyph(context, icon, 10, 10, 10, ink);
  return { data: read(), options: { pixelRatio: SCALE } };
}

/** Room around a drawn shape for its shadow, in px. */
const ROOM = 5;
const PILL = { height: 26, tail: 5, text: 12.5 } as const;
/** The largest disc a pill holds, in px. */
export const PILL_DISC = 10;
/** How far above its place the middle of a pill sits, in px. */
export const PILL_RISE = PILL.tail + PILL.height / 2;

let ruler: CanvasRenderingContext2D | null = null;
const pillFont = (font: string) => `600 ${String(PILL.text)}px ${font}`;

/** How wide a text in the pills' weight and size is, in px. */
export function textWidth(text: string, font: string): number {
  ruler ??= document.createElement("canvas").getContext("2d");
  if (ruler === null) return 0;
  ruler.font = pillFont(font);
  return ruler.measureText(text).width;
}

/** A pill's width for its text, in px. */
export const pillWidth = (text: string, font: string): number =>
  text === ""
    ? PILL.height
    : Math.ceil(PILL.height + 3 + textWidth(text, font) + 9);

/**
 * A point's pill: its colour and its value beside it, with a small tail on the
 * place it marks. The colour's disc holds the type's pictogram, or is as large
 * as the point's own radius on a point without a type.
 */
function pill(
  icon: IconName | null,
  text: string,
  fill: string,
  ink: string,
  ground: string,
  textInk: string,
  edge: string,
  font: string,
  radius: number,
): Drawn {
  const width = pillWidth(text, font);
  const { context, read } = canvas(
    width + ROOM * 2,
    PILL.height + PILL.tail + ROOM,
  );
  context.translate(ROOM, ROOM);
  const middle = width / 2;
  const { height } = PILL;
  const round = height / 2;
  const shape = new Path2D();
  shape.moveTo(round, 0);
  shape.lineTo(width - round, 0);
  shape.arc(width - round, round, round, -Math.PI / 2, Math.PI / 2);
  shape.lineTo(middle + 6, height);
  shape.quadraticCurveTo(middle + 2, height + 1, middle, height + PILL.tail);
  shape.quadraticCurveTo(middle - 2, height + 1, middle - 6, height);
  shape.lineTo(round, height);
  shape.arc(round, round, round, Math.PI / 2, (Math.PI * 3) / 2);
  shape.closePath();
  context.shadowColor = faded(BLACK, 0.3);
  context.shadowBlur = 3 * SCALE;
  context.shadowOffsetY = SCALE;
  context.fillStyle = ground;
  context.fill(shape);
  context.shadowColor = "transparent";
  context.strokeStyle = edge;
  context.lineWidth = 1;
  context.stroke(shape);
  context.fill(shape);
  context.beginPath();
  context.arc(round, round, radius, 0, Math.PI * 2);
  context.fillStyle = fill;
  context.fill();
  if (icon !== null) glyph(context, icon, round, round, 12.5, ink);
  context.font = pillFont(font);
  context.fillStyle = textInk;
  context.textBaseline = "middle";
  context.fillText(text, height + 2, round + 0.5);
  return { data: read(), options: { pixelRatio: SCALE } };
}

/** The open point's pin: a drop in its colour with its pictogram. */
function pin(icon: IconName, fill: string, ink: string, edge: string): Drawn {
  const { context, read } = canvas(40 + ROOM * 2, 50 + ROOM * 2);
  context.translate(ROOM, ROOM);
  const shape = new Path2D(
    "M20 49C18.6 49 17.6 47.9 17 46.6 14 39.8 1 33.4 1 19.6A19 18.6 0 0 1 39 19.6C39 33.4 26 39.8 23 46.6 22.4 47.9 21.4 49 20 49Z",
  );
  context.shadowColor = faded(BLACK, 0.38);
  context.shadowBlur = 4 * SCALE;
  context.shadowOffsetY = SCALE;
  context.fillStyle = fill;
  context.fill(shape);
  context.shadowColor = "transparent";
  context.strokeStyle = edge;
  context.lineWidth = 2;
  context.stroke(shape);
  glyph(context, icon, 20, 19.5, 20, ink);
  return { data: read(), options: { pixelRatio: SCALE } };
}

const scaled = (from: number, to: number): [number, number] => [
  from * SCALE,
  to * SCALE,
];

/** A point whose number has no room now. */
function dot(fill: string, edge: string): Drawn {
  const { context, read } = canvas(18, 18);
  context.beginPath();
  context.arc(9, 9, 8.5, 0, Math.PI * 2);
  context.fillStyle = edge;
  context.fill();
  context.beginPath();
  context.arc(9, 9, 6.5, 0, Math.PI * 2);
  context.fillStyle = fill;
  context.fill();
  return { data: read(), options: { pixelRatio: SCALE } };
}

/** A road's number plate, stretched to its text. */
function shield(fill: string, edge: string): Drawn {
  const { context, read } = canvas(20, 16);
  context.beginPath();
  context.roundRect(0.5, 0.5, 19, 15, 3.5);
  context.fillStyle = edge;
  context.fill();
  context.beginPath();
  context.roundRect(1.5, 1.5, 17, 13, 2.5);
  context.fillStyle = fill;
  context.fill();
  return {
    data: read(),
    options: {
      pixelRatio: SCALE,
      stretchX: [scaled(5, 15)],
      stretchY: [scaled(5, 11)],
      content: [4 * SCALE, 2 * SCALE, 16 * SCALE, 14 * SCALE],
    },
  };
}

type Kind = "landmark" | "pill" | "pin" | "dot" | "shield";

/** An image's id holds all it is drawn from, so one theme's images never show in another. */
export const imageId = (kind: Kind, ...parts: readonly string[]) =>
  JSON.stringify([kind, ...parts]);

const known = (icon: string): IconName =>
  Object.hasOwn(ICON_PATHS, icon) ? (icon as IconName) : "map-pin";

/** Whether an id names a number's or a pin's image, of which a map sees ever new ones. */
export const passing = (id: string) =>
  id.startsWith('["pill",') || id.startsWith('["pin",');

/** The image an id names, drawn when the map first asks for it. */
export function drawImage(id: string): Drawn | null {
  let parts: unknown;
  try {
    parts = JSON.parse(id);
  } catch {
    return null;
  }
  if (!Array.isArray(parts)) return null;
  const at = (index: number) => String(parts[index] ?? "");
  switch (parts[0] as Kind) {
    case "landmark":
      return landmark(known(at(1)), at(2), at(3), at(4));
    case "pill":
      return pill(
        at(1) === "" ? null : known(at(1)),
        at(2),
        at(3),
        at(4),
        at(5),
        at(6),
        at(7),
        at(8),
        Number(at(9)),
      );
    case "pin":
      return pin(known(at(1)), at(2), at(3), at(4));
    case "dot":
      return dot(at(1), at(2));
    case "shield":
      return shield(at(1), at(2));
    default:
      return null;
  }
}
