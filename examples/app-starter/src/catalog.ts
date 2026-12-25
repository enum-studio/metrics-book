import type { Line, Order, Step } from "./orders.ts";

/**
 * Who you buy from, and your price list, excl VAT. Change both to your own. The
 * names are products of the example shop's sample data.
 */
export const CURRENCY = "DKK";

export type Product = { id: string; name: string; price: string };
export type Supplier = { id: string; name: string; products: Product[] };

export const SUPPLIERS: Supplier[] = [
  {
    id: "nordic_knit",
    name: "Nordic Knit",
    products: [
      {
        id: "havbris_crew_knit",
        name: "Havbris Recycled Crew Knit",
        price: "150.00",
      },
      { id: "kilde_cardigan", name: "Kilde Wool Cardigan", price: "210.00" },
      { id: "aske_vest", name: "Aske Merino Vest", price: "95.00" },
      { id: "sten_crew_knit", name: "Sten Wool Crew Knit", price: "125.00" },
      { id: "mose_roll_neck", name: "Mose Relaxed Roll Neck", price: "155.00" },
    ],
  },
  {
    id: "cotton_house",
    name: "Cotton House",
    products: [
      { id: "skovsti_tee", name: "Skovsti Classic Tee", price: "50.00" },
      { id: "klit_polo", name: "Klit Organic Cotton Polo", price: "32.00" },
      { id: "birkely_tee", name: "Birkely Linen Tee", price: "47.00" },
    ],
  },
  {
    id: "step_works",
    name: "Step Works",
    products: [
      {
        id: "kystlinje_runner",
        name: "Kystlinje Linen Runner",
        price: "235.00",
      },
      {
        id: "bjerg_boot",
        name: "Bjerg Organic Cotton Lace Boot",
        price: "280.00",
      },
    ],
  },
  {
    id: "loom_home",
    name: "Loom Home",
    products: [
      { id: "birkely_throw", name: "Birkely Waxed Throw", price: "115.00" },
      { id: "lyng_cushion", name: "Lyng Wool Cushion Cover", price: "90.00" },
      {
        id: "vinterlys_vase",
        name: "Vinterlys Classic Bud Vase",
        price: "100.00",
      },
      {
        id: "saltvand_candle",
        name: "Saltvand Ceramic Candle",
        price: "58.00",
      },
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
      "loom_home",
      "received",
      -20,
      [["lyng_cushion", 10]],
      [
        ["sent", -30],
        ["received", -20],
      ],
    ),
    order(
      1039,
      "step_works",
      "received",
      -12,
      [["kystlinje_runner", 20]],
      [
        ["sent", -25],
        ["received", -12],
      ],
    ),
    order(
      1040,
      "loom_home",
      "confirmed",
      -4,
      [
        ["birkely_throw", 20],
        ["lyng_cushion", 30],
      ],
      [
        ["sent", -16],
        ["confirmed", -15, "14:40"],
      ],
    ),
    order(
      1042,
      "nordic_knit",
      "on_its_way",
      5,
      [["havbris_crew_knit", 120]],
      [
        ["sent", -9],
        ["confirmed", -9, "14:40"],
        ["left", -2],
      ],
    ),
    order(
      1043,
      "cotton_house",
      "confirmed",
      11,
      [
        ["skovsti_tee", 60],
        ["klit_polo", 40],
      ],
      [
        ["sent", -3],
        ["confirmed", -2],
      ],
    ),
    order(
      1047,
      "step_works",
      "confirmed",
      9,
      [["bjerg_boot", 40]],
      [
        ["sent", -2],
        ["confirmed", -1],
      ],
    ),
    order(
      1052,
      "nordic_knit",
      "draft",
      27,
      [
        ["kilde_cardigan", 24],
        ["aske_vest", 40],
        ["sten_crew_knit", 30],
      ],
      [],
    ),
  ];
}
