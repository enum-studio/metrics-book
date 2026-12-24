import { lazy } from "react";
import Alerts from "./alerts";
import AppViewStill from "./app-view/still";
import Areas from "./areas";
import Bridge from "./bridge";
import Drivers from "./drivers";
import Equation from "./equation/equation";
import Glossary from "./glossary";
import KpiTiles from "./kpi-tiles";
import MapBlock from "./map";
import MetricCard from "./metric-card/metric-card";
import MetricList from "./metric-list";
import Metrics from "./metrics";
import Naming from "./naming";
import Notice from "./notice";
import Pivot from "./pivot";
import ProfitAndLoss from "./profit-and-loss";
import Records from "./records";
import Table from "./table";
import Trend from "./trend";
import Statement from "./statement";
import Waterfall from "./waterfall";
import type { Block } from "./types";

const CustomBlock = lazy(() => import("./custom"));

/**
 * The one map from a block's name in a page file to the component that draws
 * it. A block this map lacks shows a "not drawn yet" panel, so each later
 * block adds one line here. These are the blocks as the renderer draws them: a
 * view is its still form, and nothing here reaches an app (index.ts).
 */
export const pageBlocks = (prose: Block): Readonly<Record<string, Block>> => ({
  custom: CustomBlock,
  app: AppViewStill,
  areas: Areas,
  metrics: Metrics,
  naming: Naming,
  glossary: Glossary,
  metric_list: MetricList,
  alerts: Alerts,
  equation: Equation,
  bridge: Bridge,
  waterfall: Waterfall,
  drivers: Drivers,
  metric_card: MetricCard,
  kpi_tiles: KpiTiles,
  trend: Trend,
  notice: Notice,
  prose,
  table: Table,
  map: MapBlock,
  records: Records,
  statement: Statement,
  pivot: Pivot,
  profit_and_loss: ProfitAndLoss,
});
