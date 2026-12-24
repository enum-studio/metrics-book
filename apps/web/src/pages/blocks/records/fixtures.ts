import type { Action } from "./data";
type Field = Action["fields"][number];
/** Fields a record type can hold too: it has no row and no list field. */
type Recorded = Field & { type: Exclude<Field["type"], "row" | "list"> };
export const ACTION: Action & { fields: Recorded[] } = {
  roles: ["viewer"],
  name: "add_note",
  label: "Add note",
  entity: "shop.id",
  target: { records: "note" },
  confirm: true,
  fields: [
    { name: "text", type: "text", max: 200 },
    { name: "amount", type: "number" },
    { name: "date", type: "date" },
    { name: "done", type: "bool" },
    { name: "status", type: "choice", options: ["open", "closed"] },
    { name: "owner", type: "person" },
  ],
};
export const record = (
  id: string,
  at: string,
  text: string,
  hidden = false,
) => ({
  id,
  key: "a",
  fields: { text },
  author: "viewer_id",
  author_name: "Viewer",
  created_at: at,
  updated_at: at,
  version: 1,
  hidden,
  from: null,
  to: null,
  metric: null,
  attach_grain: null,
  narrow: {},
});
