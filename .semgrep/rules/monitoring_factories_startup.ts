// ruleid: monitoring-fetch-factory-confined
const observe = createMonitoringFetch(origin);
// ruleid: monitoring-fetch-factory-confined
const other = monitoring.createMonitoringFetch(origin);
// ruleid: monitoring-fetch-factory-confined
import { createMonitoringFetch as chooseOrigin } from "./guarded-fetch.js";
// ruleid: monitoring-fetch-factory-confined
const escaped = createMonitoringFetch;
// ruleid: monitoring-client-factory-startup-only
const client = createMonitoringClient(origin);
// ruleid: monitoring-client-factory-startup-only
const otherClient = monitoring.createMonitoringClient(origin);
// ruleid: monitoring-client-factory-startup-only
import { createMonitoringClient as chooseClient } from "./monitoring-client.js";
// ruleid: monitoring-client-factory-startup-only
const escapedClient = createMonitoringClient;
// ok: monitoring-fetch-factory-confined
const sample = await observe("filesystem");
// ok: monitoring-client-factory-startup-only
const history = await client.read("disk_history");
// ruleid: monitoring-fetch-factory-confined
const namespaceFetch = monitoring.createMonitoringFetch;
// ruleid: monitoring-client-factory-startup-only
const namespaceClient = monitoring.createMonitoringClient;
