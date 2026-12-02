// Isometric drawing for the landing page. A point on a plane (x runs down to
// the right, y down to the left, z up) is projected onto the page, and the
// helpers return SVG as strings. Shapes carry class names only, so the page's
// CSS colours them in both themes.

export const COS = 0.8660254;
export const SIN = 0.5;

export type Pt = [number, number];

export interface Box {
  x: number;
  y: number;
  z: number;
  w: number;
  d: number;
  h: number;
}

const round = (n: number) => Math.round(n * 10) / 10;
const pts = (points: Pt[]) => points.map((p) => p.join(",")).join(" ");
const attrs = (extra: Record<string, string> = {}) =>
  Object.entries(extra)
    .map(([k, v]) => ` ${k}="${v}"`)
    .join("");

/** A drawing whose plane corner (0, 0) at height 0 lands on (ox, oy). */
export function drawing(ox: number, oy: number) {
  const seen: Pt[] = [];

  const project = (x: number, y: number, z: number): Pt => [
    round((x - y) * COS + ox),
    round((x + y) * SIN + oy - z),
  ];

  function point(x: number, y: number, z: number): Pt {
    const p = project(x, y, z);
    seen.push(p);
    return p;
  }

  const matrix = (
    a: number,
    b: number,
    c: number,
    d: number,
    e: number,
    f: number,
  ) => `matrix(${[a, b, c, d, round(e), round(f)].join(",")})`;

  return {
    point,

    polygon: (points: Pt[], cls: string, extra?: Record<string, string>) =>
      `<polygon class="${cls}" points="${pts(points)}"${attrs(extra)}/>`,

    line: (a: Pt, b: Pt, cls: string, extra?: Record<string, string>) =>
      `<line class="${cls}" x1="${String(a[0])}" y1="${String(a[1])}" x2="${String(b[0])}" y2="${String(b[1])}"${attrs(extra)}/>`,

    path: (points: Pt[], cls: string, extra?: Record<string, string>) =>
      `<path class="${cls}" d="M${points.map((p) => p.join(" ")).join(" L")}"${attrs(extra)}/>`,

    node: (p: Pt, cls: string, r = 3) =>
      `<circle class="${cls}" cx="${String(p[0])}" cy="${String(p[1])}" r="${String(r)}"/>`,

    /** A box as its two visible sides, `r` (the x + w face) and `l` (the y + d face), and its top `t`. */
    box(
      { x, y, z, w, d, h }: Box,
      cls: string,
      extra?: Record<string, string>,
    ) {
      const top = z + h;
      const right: Pt[] = [
        point(x + w, y, top),
        point(x + w, y + d, top),
        point(x + w, y + d, z),
        point(x + w, y, z),
      ];
      const left: Pt[] = [
        point(x + w, y + d, top),
        point(x, y + d, top),
        point(x, y + d, z),
        point(x + w, y + d, z),
      ];
      const lid: Pt[] = [
        point(x, y, top),
        point(x + w, y, top),
        point(x + w, y + d, top),
        point(x, y + d, top),
      ];
      return (
        `<g class="${cls}"${attrs(extra)}>` +
        `<polygon class="r" points="${pts(right)}"/>` +
        `<polygon class="l" points="${pts(left)}"/>` +
        `<polygon class="t" points="${pts(lid)}"/></g>`
      );
    },

    /** Lines along x and y on the plane at height z, every `step`. A background: it may bleed past the viewBox. */
    grid(
      x0: number,
      x1: number,
      y0: number,
      y1: number,
      z: number,
      step: number,
      cls: string,
    ) {
      const lines: string[] = [];
      for (let x = x0; x <= x1; x += step) {
        const [a, b] = [project(x, y0, z), project(x, y1, z)];
        lines.push(`M${a.join(" ")} L${b.join(" ")}`);
      }
      for (let y = y0; y <= y1; y += step) {
        const [a, b] = [project(x0, y, z), project(x1, y, z)];
        lines.push(`M${a.join(" ")} L${b.join(" ")}`);
      }
      return `<path class="${cls}" d="${lines.join(" ")}"/>`;
    },

    /** The transform that lays local (u, v) on the top plane at height z: x = u, y = v. */
    onTop: (z: number) => matrix(COS, SIN, -COS, SIN, ox, oy - z),

    /** Local (u, v) on the upright plane y = const: x = u, z = z0 - v. Reads down and to the right. */
    onLeft: (y: number, z0: number) =>
      matrix(COS, SIN, 0, 1, ox - y * COS, oy + y * SIN - z0),

    /** Local (u, v) on the upright plane x = const: y = y0 - u, z = z0 - v. Reads up and to the right. */
    onRight: (x: number, y0: number, z0: number) =>
      matrix(COS, -SIN, 0, 1, ox + (x - y0) * COS, oy + (x + y0) * SIN - z0),

    /** The viewBox that holds every projected point so far, with `pad` around it. */
    fit(pad: number): [number, number, number, number] {
      const xs = seen.map((p) => p[0]);
      const ys = seen.map((p) => p[1]);
      const [x0, y0] = [Math.min(...xs) - pad, Math.min(...ys) - pad];
      return [
        Math.floor(x0),
        Math.floor(y0),
        Math.ceil(Math.max(...xs) + pad - x0),
        Math.ceil(Math.max(...ys) + pad - y0),
      ];
    },

    /** Fails the build when a projected point falls outside the drawing's viewBox. */
    assertInside(viewBox: [number, number, number, number], name: string) {
      const [vx, vy, vw, vh] = viewBox;
      const out = seen.find(
        ([px, py]) => px < vx || py < vy || px > vx + vw || py > vy + vh,
      );
      if (out)
        throw new Error(
          `${name}: point ${out.join(",")} falls outside its viewBox ${viewBox.join(" ")}`,
        );
    },
  };
}
