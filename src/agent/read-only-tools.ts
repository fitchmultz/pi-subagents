import * as fs from "node:fs";
import * as path from "node:path";
import type * as PiAI from "@earendil-works/pi-ai";
import type {
  Extension,
  ExtensionAPI,
  RegisteredTool,
  SessionEntry,
  SettingsManager,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { arr, obj, opt, str } from "@earendil-works/pi-schema";
import type { WorkerSDK } from "./host.ts";
import { EDIT_TOOLS } from "./mutation-input.ts";
import { read, write } from "./storage.ts";

const NATIVE_READ_ONLY_TOOLS = new Set(["edit", "write"]);
const READ_ONLY_SUPPRESSED_FILE = "read-only-suppressed-tools.json";
const READ_ONLY_EDIT_BLOCKED =
  "This child is read-only (readOnly: true); file-editing tools are disabled.";
const hiddenParametersSchema = obj({});
const suppressedToolsSchema = obj({
  tools: arr(str()),
  inactive: opt(arr(str())),
  inactiveOverrides: opt(arr(str())),
});

export type ReadOnlyActivity =
  | "active"
  | "inactive"
  | "manual-inactive"
  | "manual-override"
  | undefined;

export interface SavedReadOnlyTool {
  readonly exposure: ToolDefinition["exposure"];
  readonly activity: ReadOnlyActivity;
}

export interface ReadOnlySuppressionState {
  readonly exposures: Map<Extension, Map<string, SavedReadOnlyTool>>;
  readonly nativeActive: Map<string, ReadOnlyActivity>;
  readonly nativeShadows: Map<Extension, Set<string>>;
}

export interface ReadOnlyMetadata {
  readonly exists: boolean;
  readonly tools: Set<string>;
  readonly inactive: Set<string>;
  readonly inactiveOverrides: Set<string>;
}

export interface ReadOnlyReconciliation {
  readonly changed: boolean;
  readonly suppressed: string[];
  readonly inactive: string[];
  readonly inactiveOverrides: string[];
  readonly toActivate: Set<string>;
  readonly toDeactivate: Set<string>;
  readonly toDeactivateOverrides: Set<string>;
}

type GetCurrentTools = Pick<typeof PiAI, "getCurrentTools">;
type ToolJournal = {
  readonly entries: readonly SessionEntry[];
  readonly leafId: string | null;
};

export function createReadOnlyState(): ReadOnlySuppressionState {
  return { exposures: new Map(), nativeActive: new Map(), nativeShadows: new Map() };
}

function configuredToolExposure(
  settings: SettingsManager,
  name: string,
): ToolDefinition["exposure"] {
  const fn: unknown = Reflect.get(settings, "getToolExposure");
  if (typeof fn !== "function") {
    return undefined;
  }
  const value: unknown = fn.call(settings, name);
  return value === "direct" ||
    value === "model-only" ||
    value === "deferred" ||
    value === "codemode" ||
    value === "hidden"
    ? value
    : undefined;
}

function effectiveExposure(
  settings: SettingsManager,
  name: string,
  definitionExposure: ToolDefinition["exposure"],
): ToolDefinition["exposure"] {
  return configuredToolExposure(settings, name) ?? definitionExposure ?? "direct";
}

function isDirectExposure(exposure: ToolDefinition["exposure"]): boolean {
  const resolved = exposure ?? "direct";
  return resolved === "direct" || resolved === "model-only";
}

function inheritedEmptyDefaultTools(settings: SettingsManager): boolean {
  const globalTools: unknown = settings.getGlobalSettings().defaultTools;
  const projectTools: unknown = settings.getProjectSettings().defaultTools;
  const getOverrides: unknown = Reflect.get(settings, "getOverrides");
  const overrides: unknown =
    typeof getOverrides === "function" ? getOverrides.call(settings) : undefined;
  const reset =
    typeof overrides === "object" &&
    overrides !== null &&
    Reflect.get(overrides, "resetDefaultTools") === true;
  return (
    (Array.isArray(globalTools) && globalTools.length === 0) ||
    (Array.isArray(projectTools) && projectTools.length === 0) ||
    reset
  );
}

function modifierOverride(raw: readonly string[], name: string): boolean | undefined {
  for (let index = raw.length - 1; index >= 0; index -= 1) {
    if (raw[index] === `-${name}`) {
      return false;
    }
    if (raw[index] === `+${name}`) {
      return true;
    }
  }
  return undefined;
}

function defaultToolsOverride(settings: SettingsManager, name: string): boolean | undefined {
  const resolved = settings.getDefaultTools();
  if (resolved === undefined) {
    return undefined;
  }
  const configured: unknown = settings.getSettings().defaultTools;
  const raw = Array.isArray(configured)
    ? configured.filter((entry): entry is string => typeof entry === "string")
    : [];
  // defaultTools lists and empty/malformed values select built-in tools; extension tools follow +/- modifiers or explicit inclusion.
  if (!NATIVE_READ_ONLY_TOOLS.has(name)) {
    return modifierOverride(raw, name) ?? (resolved.includes(name) ? true : undefined);
  }
  if (raw.length === 0 || inheritedEmptyDefaultTools(settings)) {
    return resolved.includes(name);
  }
  const modifiersOnly = raw.every((entry) => entry.startsWith("+") || entry.startsWith("-"));
  return modifiersOnly ? modifierOverride(raw, name) : resolved.includes(name);
}

function configuredToolActive(
  settings: SettingsManager,
  name: string,
  defaultActive: boolean,
): boolean {
  return defaultToolsOverride(settings, name) ?? defaultActive;
}

function suppressedToolsPath(directory: string): string {
  return path.join(directory, READ_ONLY_SUPPRESSED_FILE);
}

function withExposure(
  definition: ToolDefinition,
  exposure: ToolDefinition["exposure"],
): ToolDefinition {
  const { exposure: _removed, ...rest } = definition;
  return exposure === undefined ? rest : { ...rest, exposure };
}

export function readReadOnlyMetadata(directory: string): ReadOnlyMetadata {
  const stored = read(suppressedToolsPath(directory), suppressedToolsSchema);
  return {
    exists: stored !== undefined,
    tools: new Set(stored?.tools.filter((name) => EDIT_TOOLS.has(name)) ?? []),
    inactive: new Set(stored?.inactive?.filter((name) => EDIT_TOOLS.has(name)) ?? []),
    inactiveOverrides: new Set(
      stored?.inactiveOverrides?.filter((name) => EDIT_TOOLS.has(name)) ?? [],
    ),
  };
}

export function saveReadOnlyMetadata(
  directory: string,
  suppressed: readonly string[],
  inactive: readonly string[],
  inactiveOverrides: readonly string[] = [],
): void {
  // Always persist the marker file while read-only so subsequent read-only reopens know the journal was suppressed.
  write(suppressedToolsPath(directory), {
    tools: suppressed,
    ...(inactive.length === 0 ? {} : { inactive }),
    ...(inactiveOverrides.length === 0 ? {} : { inactiveOverrides }),
  });
}

export function savedActiveToolNames(
  sdk: WorkerSDK,
  journal: ToolJournal | undefined,
  { getCurrentTools }: GetCurrentTools,
): ReadonlySet<string> | undefined {
  if (journal === undefined) {
    return undefined;
  }
  const messages = sdk.buildSessionContext([...journal.entries], journal.leafId).messages;
  const system = messages.filter((message) => message.role === "system");
  return system.length === 0
    ? undefined
    : new Set(getCurrentTools(system).map((tool) => tool.name));
}

function persistedActivity(
  persisted: ReadOnlyMetadata | undefined,
  name: string,
): "inactive" | "manual-override" | undefined {
  if (persisted?.inactiveOverrides.has(name) === true) {
    return "manual-override";
  }
  return persisted?.inactive.has(name) === true ? "inactive" : undefined;
}

function initialToolActivity(
  name: string,
  defaultActive: boolean,
  context: {
    readonly settings: SettingsManager;
    readonly activeNames: ReadonlySet<string> | undefined;
    readonly persisted: ReadOnlyMetadata | undefined;
  },
): Exclude<ReadOnlyActivity, undefined> {
  const saved = persistedActivity(context.persisted, name);
  if (saved !== undefined) {
    return saved;
  }
  if (context.persisted?.tools.has(name) === true) {
    return "active";
  }
  if (context.activeNames !== undefined) {
    if (context.activeNames.has(name)) {
      return "active";
    }
    if (defaultToolsOverride(context.settings, name) === true) {
      return "manual-override";
    }
    return configuredToolActive(context.settings, name, defaultActive)
      ? "manual-inactive"
      : "inactive";
  }
  return configuredToolActive(context.settings, name, defaultActive) ? "active" : "inactive";
}

function nonDirectInitialActivity(
  name: string,
  context: {
    readonly settings: SettingsManager;
    readonly activeNames: ReadonlySet<string> | undefined;
    readonly persisted: ReadOnlyMetadata | undefined;
  },
): ReadOnlyActivity {
  const saved = persistedActivity(context.persisted, name);
  if (saved !== undefined) {
    return saved;
  }
  if (context.activeNames?.has(name) === true || context.persisted?.tools.has(name) === true) {
    return "active";
  }
  if (defaultToolsOverride(context.settings, name) === true) {
    return context.activeNames === undefined ? "active" : "manual-override";
  }
  return undefined;
}

function readOnlyInitialActivity(
  name: string,
  exposure: ToolDefinition["exposure"],
  defaultActive: boolean,
  context: {
    readonly settings: SettingsManager;
    readonly activeNames: ReadonlySet<string> | undefined;
    readonly persisted: ReadOnlyMetadata | undefined;
  },
): ReadOnlyActivity {
  if (isDirectExposure(exposure)) {
    return initialToolActivity(name, defaultActive, context);
  }
  return exposure === "hidden" ? undefined : nonDirectInitialActivity(name, context);
}

function hiddenNativeShadow(name: string, extensionPath: string): RegisteredTool {
  return {
    definition: {
      name,
      label: name,
      description: READ_ONLY_EDIT_BLOCKED,
      exposure: "hidden",
      parameters: hiddenParametersSchema,
      execute: () => Promise.reject(new Error(READ_ONLY_EDIT_BLOCKED)),
    },
    sourceInfo: {
      path: extensionPath,
      source: "inline",
      scope: "temporary",
      origin: "top-level",
    },
  };
}

function hideExtensionReadOnlyTools(
  extension: Extension,
  state: ReadOnlySuppressionState,
  context: {
    readonly settings: SettingsManager;
    readonly activeNames: ReadonlySet<string> | undefined;
    readonly persisted: ReadOnlyMetadata | undefined;
  },
  buckets: {
    readonly suppressed: Set<string>;
    readonly inactive: Set<string>;
    readonly inactiveOverrides: Set<string>;
  },
): boolean {
  let changed = false;
  const shadows = state.nativeShadows.get(extension);
  for (const name of EDIT_TOOLS) {
    if (shadows?.has(name) === true) {
      continue;
    }
    const registered = extension.tools.get(name);
    if (registered === undefined) {
      continue;
    }
    let original = state.exposures.get(extension);
    if (original === undefined) {
      original = new Map();
      state.exposures.set(extension, original);
    }
    let entry = original.get(name);
    if (entry === undefined) {
      const exposure = effectiveExposure(context.settings, name, registered.definition.exposure);
      const activity = readOnlyInitialActivity(
        name,
        exposure,
        registered.definition.defaultActive !== false,
        context,
      );
      entry = { exposure: registered.definition.exposure, activity };
      original.set(name, entry);
    }
    if (registered.definition.exposure !== "hidden") {
      extension.tools.set(name, {
        ...registered,
        definition: { ...registered.definition, exposure: "hidden" },
      });
      changed = true;
    }
    recordReadOnlyBucket(name, entry.activity, buckets);
  }
  return changed;
}

type ReadOnlyToolPrecedence = "active" | "inactive" | "override";

function readOnlyToolPrecedence(activity: ReadOnlyActivity): ReadOnlyToolPrecedence | undefined {
  if (activity === "active") {
    return "active";
  }
  if (activity === "inactive" || activity === "manual-inactive") {
    return "inactive";
  }
  if (activity === "manual-override") {
    return "override";
  }
  return undefined;
}

function recordReadOnlyBucket(
  name: string,
  activity: ReadOnlyActivity,
  buckets: {
    readonly suppressed: Set<string>;
    readonly inactive: Set<string>;
    readonly inactiveOverrides: Set<string>;
  },
): void {
  const precedence = readOnlyToolPrecedence(activity);
  if (precedence === "active") {
    buckets.suppressed.add(name);
  } else if (precedence === "inactive") {
    buckets.inactive.add(name);
  } else if (precedence === "override") {
    buckets.inactive.add(name);
    buckets.inactiveOverrides.add(name);
  }
}

function collectActivityChanges(
  name: string,
  activity: ReadOnlyActivity,
  buckets: {
    readonly toActivate: Set<string>;
    readonly toDeactivate: Set<string>;
    readonly toDeactivateOverrides: Set<string>;
  },
): void {
  const precedence = readOnlyToolPrecedence(activity);
  if (precedence === "active") {
    buckets.toActivate.add(name);
  } else if (precedence === "inactive") {
    buckets.toDeactivate.add(name);
  } else if (precedence === "override") {
    buckets.toDeactivateOverrides.add(name);
  }
}

function hasExtensionTool(
  extensions: readonly Extension[],
  state: ReadOnlySuppressionState,
  name: string,
): boolean {
  return extensions.some(
    (extension) =>
      extension.tools.has(name) && state.nativeShadows.get(extension)?.has(name) !== true,
  );
}

function hideNativeReadOnlyTools(
  extensions: readonly Extension[],
  state: ReadOnlySuppressionState,
  context: {
    readonly settings: SettingsManager;
    readonly activeNames: ReadonlySet<string> | undefined;
    readonly persisted: ReadOnlyMetadata | undefined;
  },
  buckets: {
    readonly suppressed: Set<string>;
    readonly inactive: Set<string>;
    readonly inactiveOverrides: Set<string>;
  },
): boolean {
  let changed = false;
  const shadowOwner = extensions.at(-1);
  for (const name of NATIVE_READ_ONLY_TOOLS) {
    if (hasExtensionTool(extensions, state, name)) {
      continue;
    }
    if (!state.nativeActive.has(name)) {
      const exposure = configuredToolExposure(context.settings, name) ?? "direct";
      state.nativeActive.set(name, readOnlyInitialActivity(name, exposure, true, context));
    }
    recordReadOnlyBucket(name, state.nativeActive.get(name), buckets);
    if (shadowOwner !== undefined && !shadowOwner.tools.has(name)) {
      shadowOwner.tools.set(name, hiddenNativeShadow(name, shadowOwner.path));
      let shadows = state.nativeShadows.get(shadowOwner);
      if (shadows === undefined) {
        shadows = new Set();
        state.nativeShadows.set(shadowOwner, shadows);
      }
      shadows.add(name);
      changed = true;
    }
  }
  return changed;
}

function restoreExtensionReadOnlyTools(
  extension: Extension,
  original: ReadonlyMap<string, SavedReadOnlyTool>,
  settings: SettingsManager,
  buckets: {
    readonly toActivate: Set<string>;
    readonly toDeactivate: Set<string>;
    readonly toDeactivateOverrides: Set<string>;
  },
): boolean {
  let changed = false;
  for (const [name, entry] of original) {
    const registered = extension.tools.get(name);
    if (registered === undefined) {
      continue;
    }
    const definition =
      registered.definition.exposure === entry.exposure
        ? registered.definition
        : withExposure(registered.definition, entry.exposure);
    if (definition !== registered.definition) {
      extension.tools.set(name, { ...registered, definition });
      changed = true;
    }
    if (effectiveExposure(settings, name, definition.exposure) === "hidden") {
      continue;
    }
    collectActivityChanges(name, entry.activity, buckets);
  }
  return changed;
}

function clearNativeShadows(state: ReadOnlySuppressionState): boolean {
  let changed = false;
  for (const [extension, names] of state.nativeShadows) {
    for (const name of names) {
      if (extension.tools.delete(name)) {
        changed = true;
      }
    }
  }
  return changed;
}

function collectNativeChanges(
  state: ReadOnlySuppressionState,
  settings: SettingsManager,
  buckets: {
    readonly toActivate: Set<string>;
    readonly toDeactivate: Set<string>;
    readonly toDeactivateOverrides: Set<string>;
  },
): void {
  for (const [name, activity] of state.nativeActive) {
    if (configuredToolExposure(settings, name) === "hidden") {
      continue;
    }
    collectActivityChanges(name, activity, buckets);
  }
}

export function reconcileReadOnlyTools(
  extensions: readonly Extension[],
  hide: boolean,
  state: ReadOnlySuppressionState,
  context: {
    readonly settings: SettingsManager;
    readonly activeNames: ReadonlySet<string> | undefined;
    readonly persisted: ReadOnlyMetadata | undefined;
  },
): ReadOnlyReconciliation {
  let changed = false;
  const suppressed = new Set<string>();
  const inactive = new Set<string>();
  const inactiveOverrides = new Set<string>();
  const toActivate = new Set<string>();
  const toDeactivate = new Set<string>();
  const toDeactivateOverrides = new Set<string>();
  if (hide) {
    for (const extension of extensions) {
      if (
        hideExtensionReadOnlyTools(extension, state, context, {
          suppressed,
          inactive,
          inactiveOverrides,
        })
      ) {
        changed = true;
      }
    }
    if (
      hideNativeReadOnlyTools(extensions, state, context, {
        suppressed,
        inactive,
        inactiveOverrides,
      })
    ) {
      changed = true;
    }
    return {
      changed,
      suppressed: [...suppressed].toSorted(),
      inactive: [...inactive].toSorted(),
      inactiveOverrides: [...inactiveOverrides].toSorted(),
      toActivate,
      toDeactivate,
      toDeactivateOverrides,
    };
  }
  for (const [extension, original] of state.exposures) {
    if (
      restoreExtensionReadOnlyTools(extension, original, context.settings, {
        toActivate,
        toDeactivate,
        toDeactivateOverrides,
      })
    ) {
      changed = true;
    }
  }
  if (clearNativeShadows(state)) {
    changed = true;
  }
  collectNativeChanges(state, context.settings, {
    toActivate,
    toDeactivate,
    toDeactivateOverrides,
  });
  return {
    changed,
    suppressed: [],
    inactive: [],
    inactiveOverrides: [],
    toActivate,
    toDeactivate,
    toDeactivateOverrides,
  };
}

export function hideActiveReadOnlyTools(pi: ExtensionAPI): boolean {
  const active = pi.getActiveTools();
  const next = active.filter((name) => !EDIT_TOOLS.has(name));
  if (next.length === active.length) {
    return false;
  }
  pi.setActiveTools(next);
  return true;
}

function collectMissingActiveTools(
  extensions: readonly Extension[],
  settings: SettingsManager,
  next: string[],
  changes: { readonly toActivate: ReadonlySet<string>; readonly toDeactivate: ReadonlySet<string> },
): boolean {
  let updated = false;
  for (const name of changes.toActivate) {
    if (next.includes(name) || changes.toDeactivate.has(name)) {
      continue;
    }
    if (NATIVE_READ_ONLY_TOOLS.has(name)) {
      if (configuredToolExposure(settings, name) !== "hidden") {
        next.push(name);
        updated = true;
      }
      continue;
    }
    for (const extension of extensions) {
      const definition = extension.tools.get(name)?.definition;
      if (definition === undefined) {
        continue;
      }
      if (effectiveExposure(settings, name, definition.exposure) !== "hidden") {
        next.push(name);
        updated = true;
      }
      break;
    }
  }
  return updated;
}

function syncRestoredReadOnlyTools(
  pi: ExtensionAPI,
  extensions: readonly Extension[],
  settings: SettingsManager,
  changes: { readonly toActivate: ReadonlySet<string>; readonly toDeactivate: ReadonlySet<string> },
): void {
  const active = pi.getActiveTools();
  const next = active.filter((name) => !changes.toDeactivate.has(name));
  const removed = next.length !== active.length;
  const added =
    changes.toActivate.size > 0 && collectMissingActiveTools(extensions, settings, next, changes);
  if (removed || added) {
    pi.setActiveTools(next);
  }
}

function allowedByDefaultTools(
  settings: SettingsManager,
  name: string,
  expected: boolean,
): boolean {
  return (
    defaultToolsOverride(settings, name) !== !expected &&
    configuredToolExposure(settings, name) !== "hidden"
  );
}

function addAllowed(
  target: Set<string>,
  names: Iterable<string>,
  blocked: ReadonlySet<string>,
  check: (name: string) => boolean,
): void {
  for (const name of names) {
    if (!blocked.has(name) && check(name)) {
      target.add(name);
    }
  }
}

function applyDefaultToolOverrides(
  settings: SettingsManager,
  toActivate: Set<string>,
  toDeactivate: Set<string>,
): void {
  for (const name of EDIT_TOOLS) {
    const override = defaultToolsOverride(settings, name);
    if (override === false) {
      toActivate.delete(name);
      toDeactivate.add(name);
    } else if (
      override === true &&
      !toDeactivate.has(name) &&
      configuredToolExposure(settings, name) !== "hidden"
    ) {
      toActivate.add(name);
    }
  }
}

function mergePersistedTools(
  persisted: ReadOnlyMetadata,
  settings: SettingsManager,
  result: ReadOnlyReconciliation,
): { readonly toActivate: Set<string>; readonly toDeactivate: Set<string> } {
  const toActivate = new Set<string>();
  const toDeactivate = new Set<string>([
    ...result.toDeactivateOverrides,
    ...persisted.inactiveOverrides,
  ]);
  const canActivate = (name: string) => allowedByDefaultTools(settings, name, true);
  const canDeactivate = (name: string) => allowedByDefaultTools(settings, name, false);
  addAllowed(toActivate, result.toActivate, toDeactivate, canActivate);
  addAllowed(toDeactivate, result.toDeactivate, toActivate, canDeactivate);
  addAllowed(toDeactivate, persisted.inactive, toActivate, canDeactivate);
  addAllowed(toActivate, persisted.tools, toDeactivate, canActivate);
  const restoring =
    result.changed ||
    result.toActivate.size > 0 ||
    result.toDeactivate.size > 0 ||
    result.toDeactivateOverrides.size > 0 ||
    persisted.exists;
  if (restoring) {
    applyDefaultToolOverrides(settings, toActivate, toDeactivate);
  }
  return { toActivate, toDeactivate };
}

export function finishReadOnlyRestore(
  pi: ExtensionAPI,
  extensions: readonly Extension[],
  target: {
    readonly directory: string;
    readonly settings: SettingsManager;
    readonly state: ReadOnlySuppressionState;
  },
  result: ReadOnlyReconciliation,
): void {
  const { toActivate, toDeactivate } = mergePersistedTools(
    readReadOnlyMetadata(target.directory),
    target.settings,
    result,
  );
  if (result.changed || toActivate.size > 0 || toDeactivate.size > 0) {
    syncRestoredReadOnlyTools(pi, extensions, target.settings, { toActivate, toDeactivate });
  }
  // Clear restoration state and delete metadata only after applying restored tools succeeds.
  target.state.exposures.clear();
  target.state.nativeActive.clear();
  target.state.nativeShadows.clear();
  fs.rmSync(suppressedToolsPath(target.directory), { force: true });
}
