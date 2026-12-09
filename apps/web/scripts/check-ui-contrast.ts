/**
 * Text whose contrast with its ground is under WCAG's floor: 4.5:1, or 3:1 for
 * large text. Reads SVG text's fill, a field's value or placeholder, and every
 * ancestor's opacity. Skips a disabled control, one in a disabled fieldset, and
 * anything under aria-disabled="true": WCAG 1.4.3 exempts an inactive
 * component. AGENTS.md (Check) lists what it cannot see. Runs in the page.
 */
export function lowContrast(): string[] {
  type Rgba = [number, number, number, number];
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 1;
  const context = canvas.getContext("2d", { willReadFrequently: true });
  if (context === null)
    throw new Error("The page has no 2d canvas to read colours with");
  // The browser resolves any CSS colour (hex, oklch, color-mix) by painting it.
  const rgba = (color: string): Rgba => {
    context.clearRect(0, 0, 1, 1);
    context.fillStyle = color;
    context.fillRect(0, 0, 1, 1);
    const [r = 0, g = 0, b = 0, a = 0] = context.getImageData(0, 0, 1, 1).data;
    return [r, g, b, a / 255];
  };
  const over = (top: Rgba, bottom: Rgba): Rgba => {
    const below = bottom[3] * (1 - top[3]);
    const alpha = top[3] + below;
    if (alpha === 0) return [0, 0, 0, 0];
    const mix = (i: 0 | 1 | 2) => (top[i] * top[3] + bottom[i] * below) / alpha;
    return [mix(0), mix(1), mix(2), alpha];
  };
  // Under a page that paints no background of its own (the api's own sign-in,
  // consent and device pages) lies the browser's canvas, in the root's colour
  // scheme: a probe in the root resolves it.
  const probe = document.createElement("div");
  probe.style.backgroundColor = "Canvas";
  document.documentElement.append(probe);
  const canvasColor = rgba(getComputedStyle(probe).backgroundColor);
  probe.remove();
  // The text's pixel and the pixel beside it, built outward from the element:
  // each ancestor paints its background under both, then fades both together.
  const composited = (element: Element, ink: Rgba): [Rgba, Rgba] => {
    let fore = ink;
    let back: Rgba = [0, 0, 0, 0];
    for (let at: Element | null = element; at !== null; at = at.parentElement) {
      const style = getComputedStyle(at);
      const fill = rgba(style.backgroundColor);
      const opacity = Number(style.opacity);
      fore = over(fore, fill);
      back = over(back, fill);
      fore[3] *= opacity;
      back[3] *= opacity;
    }
    return [over(fore, canvasColor), over(back, canvasColor)];
  };
  const faded = (element: Element): boolean => {
    for (let at: Element | null = element; at !== null; at = at.parentElement)
      if (Number(getComputedStyle(at).opacity) === 0) return true;
    return false;
  };
  const luminance = (color: Rgba) => {
    const linear = (channel: number) => {
      const value = channel / 255;
      return value <= 0.04045
        ? value / 12.92
        : ((value + 0.055) / 1.055) ** 2.4;
    };
    return (
      0.2126 * linear(color[0]) +
      0.7152 * linear(color[1]) +
      0.0722 * linear(color[2])
    );
  };
  // What the element shows, in what colour. A field draws no text node: its
  // value, or else its placeholder in that pseudo-element's colour.
  const noText = [
    "checkbox",
    "color",
    "file",
    "hidden",
    "image",
    "radio",
    "range",
  ];
  const shown = (element: Element, style: CSSStyleDeclaration) => {
    const paint = element instanceof SVGElement ? style.fill : style.color;
    if (element instanceof HTMLSelectElement)
      return { text: element.selectedOptions[0]?.text ?? "", paint };
    if (
      element instanceof HTMLTextAreaElement ||
      (element instanceof HTMLInputElement && !noText.includes(element.type))
    )
      return element.value !== ""
        ? { text: element.value, paint }
        : {
            text: element.placeholder,
            paint: getComputedStyle(element, "::placeholder").color,
          };
    const text = [...element.childNodes]
      .filter((node) => node.nodeType === Node.TEXT_NODE)
      .map((node) => node.textContent ?? "")
      .join("");
    return { text, paint };
  };
  const failures: string[] = [];
  for (const element of document.body.querySelectorAll("*")) {
    const style = getComputedStyle(element);
    const { text, paint } = shown(element, style);
    if (
      text.trim() === "" ||
      element.getClientRects().length === 0 ||
      style.visibility === "hidden" ||
      faded(element) ||
      // Only an inactive component is exempt (WCAG 1.4.3): the control, its
      // text and its label, not a paragraph inside a disabled fieldset.
      element.matches(":disabled") ||
      element.closest(
        'button:disabled, input:disabled, select:disabled, textarea:disabled, [aria-disabled="true"]',
      ) !== null ||
      (element instanceof HTMLLabelElement &&
        element.control?.matches(":disabled") === true) ||
      // SVG text with no fill paints nothing, and a gradient has no one colour.
      paint === "none" ||
      paint.startsWith("url(")
    )
      continue;
    const [r, g, b, a] = rgba(paint);
    const ink: Rgba = [
      r,
      g,
      b,
      element instanceof SVGElement ? a * Number(style.fillOpacity) : a,
    ];
    const [fore, back] = composited(element, ink);
    const [light, dark] = [luminance(fore), luminance(back)].sort(
      (x, y) => y - x,
    );
    const ratio = ((light ?? 0) + 0.05) / ((dark ?? 0) + 0.05);
    const size = parseFloat(style.fontSize);
    const floor =
      size >= 24 || (size >= 18.66 && Number(style.fontWeight) >= 700)
        ? 3
        : 4.5;
    if (ratio < floor)
      failures.push(
        `"${text.trim().slice(0, 40)}" is ${ratio.toFixed(2)}:1, under ${String(floor)}:1`,
      );
  }
  return failures;
}
