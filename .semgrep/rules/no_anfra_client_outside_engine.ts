// Stands in for a file such as apps/api/src/services/example.ts. The rule's
// `paths:` block (apps/**, minus the engine) is not applied by
// `semgrep --test`, so the fixture lives beside the rule.

// ruleid: no-anfra-client-outside-engine, report-host-sdk-only, report-host-sdk-error-helpers-only
import { coreClient } from "@holistics/anfra-sdk/api";

// ruleid: no-anfra-client-outside-engine, report-host-sdk-only, report-host-sdk-error-helpers-only
import type { paths } from "@holistics/anfra-sdk/api";

// ruleid: no-anfra-client-outside-engine
import * as host from "@holistics/anfra-sdk/host";

// ruleid: no-anfra-client-outside-engine, report-host-sdk-only, report-host-sdk-error-helpers-only
import createClient from "openapi-fetch";

// ruleid: no-anfra-client-outside-engine, report-host-sdk-only, report-host-sdk-error-helpers-only
const lazy = await import("@holistics/anfra-sdk/api");

// ok: no-anfra-client-outside-engine
import { createSemanticEngine } from "../semantic/engine.js";

// ok: no-anfra-client-outside-engine
import { Hono } from "hono";

// ruleid: no-anfra-client-outside-engine, report-host-sdk-only, report-host-sdk-error-helpers-only
export * from "@holistics/anfra-sdk/api";

// ruleid: no-anfra-client-outside-engine, report-host-sdk-only, report-host-sdk-error-helpers-only
export { coreClient } from "@holistics/anfra-sdk/api";

// ruleid: no-anfra-client-outside-engine, report-host-sdk-only, report-host-sdk-error-helpers-only
export { default as createClient } from "openapi-fetch";

// ruleid: no-anfra-client-outside-engine, report-host-sdk-only, report-host-sdk-error-helpers-only
export type { paths as anfraPaths } from "@holistics/anfra-sdk/api";

// ruleid: no-anfra-client-outside-engine, report-host-sdk-only, report-host-sdk-error-helpers-only
export type { ClientOptions } from "openapi-fetch";

// ruleid: no-anfra-client-outside-engine, report-host-sdk-only, report-host-sdk-error-helpers-only
export { type ClientOptions } from "openapi-fetch";

// ruleid: no-anfra-client-outside-engine, report-host-sdk-only, report-host-sdk-error-helpers-only
export { coreClient as c, type paths as p } from "@holistics/anfra-sdk/api";

// ruleid: no-typed-client-in-api
export { type ClientOptions as Options } from "@metrics-book/client";

// ruleid: no-typed-client-in-api
export type { Api } from "@metrics-book/client";

// ruleid: no-typed-client-in-api
import { createApi } from "@metrics-book/client";

// ok: no-anfra-client-outside-engine, no-typed-client-in-api
export type { Local } from "./local.js";

// ok: no-anfra-client-outside-engine, no-typed-client-in-api
export { type Local as Other } from "./local.js";

// ruleid: no-anfra-client-outside-engine, report-host-sdk-only, report-host-sdk-error-helpers-only
import { coreClient as relative } from "../../node_modules/@holistics/anfra-sdk/dist/api.js";

// ruleid: no-anfra-client-outside-engine, report-host-sdk-only
import { DataAppError, fromHttpStatus } from "@holistics/anfra-sdk/common";

// ruleid: no-anfra-client-outside-engine, report-host-sdk-only, report-host-sdk-error-helpers-only
import {
  DataAppError,
  fromHttpStatus,
  callFailed,
} from "@holistics/anfra-sdk/common";

// ruleid: no-anfra-client-outside-engine, report-host-sdk-only, report-host-sdk-error-helpers-only
import * as common from "@holistics/anfra-sdk/common";

// ruleid: no-anfra-client-outside-engine, report-host-sdk-only, report-host-sdk-error-helpers-only
import commonDefault from "@holistics/anfra-sdk/common";

// ruleid: no-anfra-client-outside-engine, report-host-sdk-only
import { fromHttpStatus, DataAppError } from "@holistics/anfra-sdk/common";

// ruleid: no-anfra-client-outside-engine, report-host-sdk-only, report-host-sdk-error-helpers-only
import {
  DataAppError,
  fromHttpStatus,
} from "@holistics/anfra-sdk/common/index.js";

// ruleid: no-anfra-client-outside-engine, report-host-sdk-only, report-host-sdk-error-helpers-only
import {
  DataAppError,
  fromHttpStatus,
} from "@holistics/anfra-sdk/common/../api";

// ruleid: no-anfra-client-outside-engine, report-host-sdk-only, report-host-sdk-error-helpers-only
import {
  DataAppError,
  fromHttpStatus,
} from "@holistics/anfra-sdk/common/dist/api.js";

// ruleid: no-anfra-client-outside-engine, report-host-sdk-only, report-host-sdk-error-helpers-only
import {
  DataAppError as X,
  fromHttpStatus,
} from "@holistics/anfra-sdk/common/../api";
