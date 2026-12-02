import { BarChart, CustomChart, LineChart } from "echarts/charts";
import type {
  BarSeriesOption,
  CustomSeriesOption,
  LineSeriesOption,
} from "echarts/charts";
import {
  AxisPointerComponent,
  GridComponent,
  LegendComponent,
  LegendScrollComponent,
  MarkAreaComponent,
  MarkLineComponent,
  MarkPointComponent,
  ToolboxComponent,
  TooltipComponent,
} from "echarts/components";
import type {
  AxisPointerComponentOption,
  GridComponentOption,
  LegendComponentOption,
  ToolboxComponentOption,
  TooltipComponentOption,
} from "echarts/components";
import type { XAXisComponentOption, YAXisComponentOption } from "echarts";
import * as echarts from "echarts/core";
import type { ComposeOption } from "echarts/core";
import { SVGRenderer } from "echarts/renderers";
import { LabelLayout } from "echarts/features";

/**
 * The one place ECharts is loaded. Only what the screens draw is registered,
 * so the bundle carries nothing else, and the SVG renderer, so a chart is
 * sharp at any zoom and matches the server's rendering for agents. A screen
 * that needs another chart type or component adds it here.
 */
echarts.use([
  LineChart,
  BarChart,
  CustomChart,
  GridComponent,
  TooltipComponent,
  LegendComponent,
  LegendScrollComponent,
  LabelLayout,
  MarkLineComponent,
  MarkAreaComponent,
  MarkPointComponent,
  AxisPointerComponent,
  // Drag across a chart to zoom: the toolbox's data zoom select, its toolbar hidden.
  ToolboxComponent,
  SVGRenderer,
]);

/** An option built only from what is registered above. */
export type ChartOption = ComposeOption<
  | LineSeriesOption
  | BarSeriesOption
  | CustomSeriesOption
  | AxisPointerComponentOption
  | GridComponentOption
  | TooltipComponentOption
  | ToolboxComponentOption
  | LegendComponentOption
  | XAXisComponentOption
  | YAXisComponentOption
>;

export { echarts };
