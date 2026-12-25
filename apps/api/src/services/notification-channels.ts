import { Ajv2020 } from "ajv/dist/2020.js";
import { readAccessFile } from "../access/project-access.js";

const configValidator = new Ajv2020().compile<{
  notifications?: { email?: boolean; slack?: boolean };
}>({
  type: "object",
  properties: {
    notifications: {
      type: "object",
      properties: { email: { type: "boolean" }, slack: { type: "boolean" } },
    },
  },
});

/**
 * The channels the project's stack.yml turns on, beside the inbox. In a file of its own:
 * the migrations read it before anything else runs, and need none of the services.
 */
export function notificationChannels(root: string): string[] {
  const config = readAccessFile(
    root,
    "stack.yml",
    configValidator,
  ).notifications;
  return [
    "inbox",
    ...(config?.email ? ["email"] : []),
    ...(config?.slack ? ["slack"] : []),
  ];
}
