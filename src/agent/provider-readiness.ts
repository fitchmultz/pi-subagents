import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { isRecord } from "../shared/unknown.ts";
import type { Launch } from "./contracts.ts";
import { loadHostAI } from "./host.ts";

type ModelRuntime = AgentSession["modelRuntime"];
/** Returns true when the selected provider should resolve auth again. */
type RetryCommand = (signal: AbortSignal) => boolean | Promise<boolean>;

interface CredentialReader {
  readonly read: (provider: string, options: { signal: AbortSignal }) => Promise<unknown>;
}

function supportsCredentialRead(value: unknown): value is CredentialReader {
  return isRecord(value) && typeof value["read"] === "function";
}

interface CommandCredentials {
  readonly hasCachedCommandCredential: (provider: string) => boolean;
  readonly refreshCachedCredential: (
    provider: string,
    options: { signal: AbortSignal },
  ) => Promise<boolean>;
}

function supportsCommandRefresh(value: unknown): value is CommandCredentials {
  return (
    isRecord(value) &&
    typeof value["hasCachedCommandCredential"] === "function" &&
    typeof value["refreshCachedCredential"] === "function"
  );
}

async function commandRetry(
  launch: Launch,
  runtime: ModelRuntime,
  credentials: CredentialReader,
): Promise<RetryCommand | undefined> {
  const { provider } = launch;
  const registration: unknown = runtime.getRegisteredProviderConfig(provider);
  if (
    runtime.getProvider(provider)?.auth.apiKey === undefined ||
    (isRecord(registration) && registration["ignoreStoredCredentials"] === true)
  ) {
    return undefined;
  }
  if (supportsCommandRefresh(credentials)) {
    if (!credentials.hasCachedCommandCredential(provider)) {
      return undefined;
    }
    // Use the live bundled runtime's cache. A successful refresh is ready for normal admission.
    return async (signal) =>
      credentials.hasCachedCommandCredential(provider) &&
      !(await credentials.refreshCachedCredential(provider, { signal }));
  }
  return runtime.getProviderAuthStatus(provider).source === "stored"
    ? officialCommandRetry(launch)
    : undefined;
}

async function officialCommandRetry(launch: Launch): Promise<RetryCommand | undefined> {
  // Official Pi caches command failures in this unbundled SDK module. Use exactly the worker's
  // release so the invalidation reaches the same cache as its ModelRuntime.
  const { provider } = launch;
  const dist = join(launch.sdk, "dist");
  const sdk: unknown = await import(pathToFileURL(join(dist, "index.js")).href);
  const config: unknown = await import(
    pathToFileURL(join(dist, "core", "resolve-config-value.js")).href
  );
  if (!isRecord(sdk) || !isRecord(config)) {
    return undefined;
  }
  const readStored = sdk["readStoredCredential"];
  const isCommand = config["isCommandConfigValue"];
  const clearEntry = config["clearConfigValueCacheEntry"];
  if (
    typeof readStored !== "function" ||
    typeof isCommand !== "function" ||
    typeof clearEntry !== "function"
  ) {
    return undefined;
  }
  const authPath = join(launch.agentDir, "auth.json");
  const storedCommand = (): string | undefined => {
    const stored: unknown = Reflect.apply(readStored, undefined, [provider, authPath]);
    const key = isRecord(stored) && stored["type"] === "api_key" ? stored["key"] : undefined;
    return typeof key === "string" && Reflect.apply(isCommand, undefined, [key]) === true
      ? key
      : undefined;
  };
  let failed = storedCommand();
  if (failed === undefined) {
    return undefined;
  }
  return () => {
    const command = storedCommand();
    if (command === undefined) {
      return false;
    }
    // A replacement command has not failed this check yet. Let Pi resolve it first.
    if (command === failed) {
      Reflect.apply(clearEntry, undefined, [command]);
    }
    failed = command;
    return true;
  };
}

async function failedCommand(
  runtime: ModelRuntime,
  credentials: CredentialReader,
  provider: string,
  signal: AbortSignal,
): Promise<boolean> {
  if ((await runtime.checkAuth(provider, { signal })) !== undefined) {
    return false;
  }
  // checkAuth has already resolved this stored command. Inspect that same native cached result:
  // a usable key can still have undefined auth when other provider configuration is missing.
  const credential = await credentials.read(provider, { signal });
  return (
    isRecord(credential) && credential["type"] === "api_key" && credential["key"] === undefined
  );
}

/** Wait only for the selected provider's failed stored key command, before admitting the prompt. */
export async function waitForProvider({
  launch,
  session,
  signal,
  onRetrying,
}: {
  launch: Launch;
  session: AgentSession;
  signal: AbortSignal;
  onRetrying: (retrying: boolean) => void;
}): Promise<void> {
  signal.throwIfAborted();
  const { provider } = launch;
  const { modelRuntime, settingsManager } = session;
  if (session.model?.provider !== provider || modelRuntime.hasConfiguredAuth(provider)) {
    return;
  }
  const settings = settingsManager.getRetrySettings();
  if (!settings.enabled || settings.maxRetries <= 0) {
    return;
  }
  const credentials: unknown = Reflect.get(modelRuntime, "credentials");
  if (!supportsCredentialRead(credentials)) {
    return;
  }
  const retry = await commandRetry(launch, modelRuntime, credentials);
  if (!retry || !(await failedCommand(modelRuntime, credentials, provider, signal))) {
    return;
  }
  const ai = await loadHostAI(launch.sdk);
  const retryDelayMs = ai["retryDelayMs"];
  if (typeof retryDelayMs !== "function") {
    return;
  }
  signal.throwIfAborted();
  onRetrying(true);
  try {
    for (let attempt = 1; ; attempt++) {
      const ms: unknown = Reflect.apply(retryDelayMs, undefined, [settings, attempt]);
      if (typeof ms !== "number") {
        return;
      }
      await delay(ms, undefined, { signal });
      signal.throwIfAborted();
      if (
        modelRuntime.hasConfiguredAuth(provider) ||
        !(await retry(signal)) ||
        !(await failedCommand(modelRuntime, credentials, provider, signal))
      ) {
        return;
      }
    }
  } finally {
    onRetrying(false);
  }
}
