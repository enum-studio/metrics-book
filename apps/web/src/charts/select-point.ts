import type { echarts } from "./echarts";

/** Whether a finger is the main pointer, for the words a tooltip says. */
export const touched = () => window.matchMedia("(pointer: coarse)").matches;

/**
 * Calls `select` with the index of the point clicked, anywhere in the plot
 * above or below it, as its tooltip follows the pointer. A drag to zoom is no
 * click. A finger's first tap shows the point's tooltip; a second tap on the
 * same point selects it.
 */
export function onPoint(
  chart: ReturnType<typeof echarts.init>,
  element: HTMLElement,
  select: (index: number) => void,
): () => void {
  let finger = false;
  let shown: number | null = null;
  const press = (event: PointerEvent) => {
    finger = event.pointerType !== "mouse";
  };
  element.addEventListener("pointerdown", press, { capture: true });
  chart.getZr().on("click", ({ offsetX, offsetY }) => {
    if (!chart.containPixel({ gridIndex: 0 }, [offsetX, offsetY])) {
      shown = null;
      return;
    }
    const at: unknown = chart.convertFromPixel({ xAxisIndex: 0 }, offsetX);
    if (typeof at !== "number" || !Number.isFinite(at)) return;
    const index = Math.max(0, Math.round(at));
    if (finger && shown !== index) {
      shown = index;
      return;
    }
    select(index);
  });
  return () => {
    element.removeEventListener("pointerdown", press, { capture: true });
  };
}
