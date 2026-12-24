import type { Line, Order, Step } from "./orders.ts";

/** Who you buy from, and your price list, excl VAT. Change both to your own. */
export const CURRENCY = "DKK";

export type Product = { id: string; name: string; price: string };
export type Supplier = { id: string; name: string; products: Product[] };

export const SUPPLIERS: Supplier[] = [
  {
    id: "nordic_oak",
    name: "Nordic Oak",
    products: [
      { id: "oak_bench", name: "Oak bench", price: "310.00" },
      { id: "oak_stool", name: "Oak stool", price: "145.00" },
      { id: "oak_shelf", name: "Oak shelf", price: "95.00" },
      { id: "oak_dining_chair", name: "Oak dining chair", price: "310.00" },
      { id: "oak_table", name: "Oak table", price: "1250.00" },
    ],
  },
  {
    id: "wool_house",
    name: "Wool House",
    products: [
      { id: "wool_throw", name: "Wool throw", price: "295.00" },
      { id: "wool_cushion", name: "Wool cushion", price: "85.00" },
    ],
  },
  {
    id: "pine_co",
    name: "Pine & Co",
    products: [{ id: "pine_crate", name: "Pine crate", price: "130.00" }],
  },
  {
    id: "lamp_works",
    name: "Lamp Works",
    products: [
      { id: "desk_lamp", name: "Desk lamp", price: "420.00" },
      { id: "floor_lamp", name: "Floor lamp", price: "700.00" },
    ],
  },
];

export const supplierOf = (id: string) =>
  SUPPLIERS.find((supplier) => supplier.id === id);
export const productOf = (supplier: string, id: string) =>
  supplierOf(supplier)?.products.find((product) => product.id === id);

const DAY = 24 * 60 * 60 * 1000;

/** Orders to look at on the first start, dated around the day of that start. */
export function firstOrders(now: number): Order[] {
  const at = (days: number, time = "10:12") =>
    `${new Date(now + days * DAY).toISOString().slice(0, 10)}T${time}:00.000Z`;
  const day = (days: number) => at(days).slice(0, 10);
  const order = (
    number: number,
    supplier: string,
    state: Order["state"],
    expected: number,
    lines: [string, number][],
    events: [Step, number, string?][],
  ): Order => ({
    id: `PO-${String(number)}`,
    supplier,
    state,
    wanted: day(expected),
    ...(state !== "draft" && { expected: day(expected) }),
    note: "",
    lines: lines.map(([product, units]): Line => ({
      product,
      units,
      ...(state !== "draft" && {
        price: productOf(supplier, product)!.price,
      }),
    })),
    events: events.map(([what, days, time]) => ({
      what,
      at: at(days, time),
      ...(what === "sent" && { by: "Robin Holm" }),
    })),
    change: 0,
  });
  return [
    order(
      1038,
      "wool_house",
      "received",
      -20,
      [["wool_cushion", 10]],
      [
        ["sent", -30],
        ["received", -20],
      ],
    ),
    order(
      1039,
      "pine_co",
      "received",
      -12,
      [["pine_crate", 20]],
      [
        ["sent", -25],
        ["received", -12],
      ],
    ),
    order(
      1040,
      "wool_house",
      "confirmed",
      -4,
      [
        ["wool_throw", 20],
        ["wool_cushion", 30],
      ],
      [
        ["sent", -16],
        ["confirmed", -15, "14:40"],
      ],
    ),
    order(
      1042,
      "nordic_oak",
      "on_its_way",
      5,
      [["oak_dining_chair", 120]],
      [
        ["sent", -9],
        ["confirmed", -9, "14:40"],
        ["left", -2],
      ],
    ),
    order(
      1043,
      "lamp_works",
      "confirmed",
      11,
      [
        ["desk_lamp", 20],
        ["floor_lamp", 6],
      ],
      [
        ["sent", -3],
        ["confirmed", -2],
      ],
    ),
    order(
      1047,
      "pine_co",
      "confirmed",
      9,
      [["pine_crate", 40]],
      [
        ["sent", -2],
        ["confirmed", -1],
      ],
    ),
    order(
      1052,
      "nordic_oak",
      "draft",
      27,
      [
        ["oak_bench", 24],
        ["oak_stool", 40],
        ["oak_shelf", 30],
      ],
      [],
    ),
  ];
}
