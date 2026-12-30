import { isRecord, isUnknownArray } from "../validation.ts";

type JsonObject = Readonly<Record<string, unknown>>;

export function isPiIntercomCodexHookCommand(command: unknown, configured?: string): boolean {
  return (
    typeof command === "string" &&
    (command === configured ||
      /(?:^|[\s/'"])pi-intercom\/codex\/hook-cli\.(?:[cm]?js|ts)['"]?\s*$/.test(
        command.replaceAll("\\", "/"),
      ))
  );
}

export function hookObjects(value: unknown): readonly JsonObject[] {
  if (!isUnknownArray(value) || !value.every(isRecord)) {
    throw new Error("Expected a Codex hook list");
  }
  return value;
}

function validateDiagnostics(result: JsonObject): void {
  for (const key of ["warnings", "errors"]) {
    const messages = result[key];
    if (isUnknownArray(messages) && messages.length > 0) {
      throw new Error(`Codex hook ${key}: ${JSON.stringify(messages)}`);
    }
  }
}

export function intercomHooks(
  result: unknown,
  command?: string,
  strictDiagnostics = true,
): JsonObject[] {
  if (!isRecord(result)) {
    throw new Error("Missing hooks/list response");
  }
  if (strictDiagnostics) {
    validateDiagnostics(result);
  }
  return hookObjects(result["data"]).flatMap((group) => {
    if (strictDiagnostics) {
      validateDiagnostics(group);
    }
    return hookObjects(group["hooks"]).filter(
      (hook) =>
        hook["source"] === "user" &&
        hook["handlerType"] === "command" &&
        isPiIntercomCodexHookCommand(hook["command"], command),
    );
  });
}

export function isTrustedHook(hook: JsonObject): boolean {
  return hook["enabled"] === true && hook["trustStatus"] === "trusted";
}

export function hasTrustedSteeringHooks(result: unknown): boolean {
  try {
    const hooks = intercomHooks(result, undefined, false);
    return ["pretooluse", "posttooluse", "stop"].every((event) =>
      hooks.some(
        (hook) =>
          typeof hook["eventName"] === "string" &&
          hook["eventName"].toLowerCase() === event &&
          isTrustedHook(hook),
      ),
    );
  } catch {
    return false;
  }
}
