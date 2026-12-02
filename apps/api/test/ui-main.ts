import { QUERY_RATE_LIMIT } from "../src/services/rate-limit.js";

// A full screenshot run queries every screen in four contexts sharing one
// anonymous principal. Give this isolated fixture enough room to finish.
QUERY_RATE_LIMIT.limit = 10_000;
await import("../src/main.js");
