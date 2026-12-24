import { createApp } from "./app.ts";
import { readConfig } from "./config.ts";
import { serve } from "./node.ts";

// Node's own server around the app. A host that takes a function from a Request
// to a Response can call createApp itself and needs neither this nor node.ts.
const config = readConfig(process.env);
serve(createApp(config), config);
