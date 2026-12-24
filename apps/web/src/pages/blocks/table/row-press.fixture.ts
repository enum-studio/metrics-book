/* A page's table that offers an action on an app's operation, as its tests seed it. */
import type { Shell } from "../../data";
import type { Action } from "../records/data";

export const ENTITY = "orders.order_id";
export const INPUTS = {
  rows: ENTITY,
  columns: [{ metric: "sales", dataset: "shop" }],
  actions: ["approve_order"],
};
export const ANSWER = {
  rows: [
    { [ENTITY]: "PO-1", sales: 30 },
    { [ENTITY]: "", sales: 10 },
  ],
  key: ENTITY,
  types: {},
  data: { columns: [], rows: [] },
  formats: {},
  csv: "/api/v1/query-results/result.csv",
  capped: false,
};
export const TARGET = {
  app: "purchasing",
  operation: "approve_order",
  object: "purchase_order",
  permission: "edit_orders",
};
export const APPROVE: Action = {
  name: "approve_order",
  label: "Approve order",
  roles: [],
  entity: ENTITY,
  fields: [],
  services: { purchasing: "Purchasing" },
  target: TARGET,
};
export type ShellApp = NonNullable<Shell["apps"]>[number];
export const APP: ShellApp = {
  name: "purchasing",
  label: "Purchasing",
  origin: "https://purchasing.example.com",
  version: "menu-1",
  screens: [],
  permissions: ["edit_orders"],
  labels: {},
  actions: [],
  reads: [],
  metrics: [],
  records: [],
  pages: [],
  opens: {},
};
