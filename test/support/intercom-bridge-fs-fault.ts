import { syncBuiltinESMExports } from "node:module";

// Bridge code imports named fs exports. Restore both views before fixture cleanup.
export function syncFsFault(...mocks: { mock: { restore: () => void } }[]): Disposable {
  syncBuiltinESMExports();
  return {
    [Symbol.dispose]() {
      for (const mock of mocks) {
        mock.mock.restore();
      }
      syncBuiltinESMExports();
    },
  };
}
