// `npm run dev`: the app, and the pretend supplier beside it when the settings
// name no supplier of your own.
import { randomBytes } from "node:crypto";
import { startPretendSupplier } from "./pretend-supplier.ts";

if (!process.env.SUPPLIER_URL) {
  process.env.SUPPLIER_TOKEN ||= randomBytes(32).toString("hex");
  process.env.SUPPLIER_URL = startPretendSupplier(
    process.env.SUPPLIER_TOKEN,
    Number(process.env.SUPPLIER_PORT ?? 5175),
  );
}
await import("./server.ts");
