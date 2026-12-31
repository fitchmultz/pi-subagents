import assert from "node:assert/strict";
import { isRecord, isUnknownArray } from "../../src/shared/unknown.ts";

export interface RoamWebFacetCapture {
  readonly pageKind: Record<string, unknown>;
  readonly switchesPage: Record<string, unknown>;
  readonly catalogs: ReadonlyMap<string, Record<string, unknown>>;
  readonly copy: (locale: string, key: string, ...params: unknown[]) => string;
}

export function captureRoamWebFacet(webMod: Record<string, unknown>): RoamWebFacetCapture {
  const facet = webMod["default"];
  assert.ok(typeof facet === "function");
  let pageKind: unknown;
  let switchesPage: unknown;
  let translations: unknown;
  Reflect.apply(facet, undefined, [
    {},
    {
      capturePage(kind: unknown, page: unknown) {
        pageKind = kind;
        switchesPage = page;
      },
      contribute(_registry: unknown, value: unknown) {
        translations = value;
      },
    },
  ]);
  assert.ok(isRecord(pageKind) && isRecord(switchesPage) && isUnknownArray(translations));
  const catalogs = new Map<string, Record<string, unknown>>();
  for (const entry of translations) {
    assert.ok(
      isRecord(entry) && typeof entry["locale"] === "string" && isRecord(entry["messages"]),
    );
    catalogs.set(entry["locale"], entry["messages"]);
  }
  const copy = (locale: string, key: string, ...params: unknown[]): string => {
    const messages = catalogs.get(locale);
    assert.ok(messages !== undefined, `Missing locale catalog: ${locale}`);
    const term = messages[key];
    const line: unknown =
      typeof term === "function" ? Reflect.apply(term, undefined, params) : term;
    assert.equal(typeof line, "string", `Expected string translation for ${locale}.${key}`);
    return String(line);
  };
  return { pageKind, switchesPage, catalogs, copy };
}
