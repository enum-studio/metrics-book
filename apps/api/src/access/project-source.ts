import { projectFileValidator, readAccessFile } from "./project-access.js";

const REPOSITORY =
  /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?\/(?!\.{1,2}$)[A-Za-z0-9_.-]{1,100}(?![\s\S])/u;
const COMMIT = /^(?:[a-f0-9]{40}|[a-f0-9]{64})(?![\s\S])/u;
const MODEL_PATH =
  /^(?:[a-z0-9_-][a-z0-9_.-]*\/)*[a-z0-9_-][a-z0-9_.-]*\.sql(?![\s\S])/iu;
const sourceValidator = projectFileValidator<{
  source_repository?: string;
  publish_model_sql?: boolean;
  publish_compiled_model_sql?: boolean;
}>({
  type: "object",
  properties: {
    source_repository: { type: "string", pattern: REPOSITORY.source },
    publish_model_sql: { type: "boolean" },
    publish_compiled_model_sql: { type: "boolean" },
  },
});

export function projectSourceSettings(root: string) {
  return readAccessFile(root, "stack.yml", sourceValidator);
}

/** The manifest path is relative to the project's transform directory. */
export function modelProjectPath(path: string | null): string | undefined {
  const relative = path?.replace(/^\.\//u, "");
  return relative !== undefined &&
    relative.length <= 1024 &&
    MODEL_PATH.test(relative)
    ? `transform/${relative}`
    : undefined;
}

/** This URL is followed by a browser. The API never reads any Git object. */
export function modelSourceUrl(
  repository: string,
  commit: string,
  path: string,
): string | undefined {
  const relative = modelProjectPath(path);
  if (
    !REPOSITORY.test(repository) ||
    !COMMIT.test(commit) ||
    relative === undefined
  )
    return undefined;
  return `https://github.com/${repository}/blob/${commit}/${relative}`;
}
