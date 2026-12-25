// The app for an open demo: guests draft and send orders, and the supplier is the
// pretend one, in this process and on this machine alone. It is given no other:
// demoSettings refuses to start where SUPPLIER_URL is set.
import { randomBytes } from "node:crypto";
import { createApp } from "./app.ts";
import { demoSettings } from "./config.ts";
import { serve } from "./node.ts";
import { startPretendSupplier } from "./pretend-supplier.ts";

const settings = demoSettings(process.env);
const supplierToken = randomBytes(32).toString("hex");
const supplierUrl = startPretendSupplier(supplierToken, 5175);
const config = { ...settings, supplierUrl, supplierToken };
// Anybody at all may write to it, so it holds little for each and not for long.
serve(createApp(config), config, {
  bodyBytes: 16 * 1024,
  connections: 50,
  headersMs: 3000,
  requestMs: 5000,
});
