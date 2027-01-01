import { sep } from "node:path";
import { stub } from "sinon";
import { DirectoryWatch } from "../../src/agent/wake.ts";

interface WatchArm {
  readonly directory: string;
  readonly targets: ReadonlySet<string> | undefined;
}

interface TrackOptions {
  readonly allowHint?: (directory: string, file: string | null) => boolean;
  readonly onArm?: (arm: WatchArm) => void;
  readonly watchClass?: typeof DirectoryWatch;
}

/** Observe successful arms while leaving the selected filesystem backend running. */
export function trackDirectoryArms(
  root: string,
  { allowHint, onArm, watchClass = DirectoryWatch }: TrackOptions = {},
): Disposable & { readonly arms: readonly WatchArm[] } {
  const arms: WatchArm[] = [];
  const gated = new WeakSet<DirectoryWatch>();
  const ensure = stub(watchClass.prototype, "ensure");
  ensure.callsFake(function (this: DirectoryWatch, targets?: ReadonlySet<string>) {
    const directory = this["directory"];
    if (directory !== root && !directory.startsWith(root + sep)) {
      return ensure.wrappedMethod.call(this, targets);
    }
    if (allowHint !== undefined && !gated.has(this)) {
      // Mute delivery before the filter can invalidate any cached inventory.
      // The real watch still handles arming, rebinding, and filesystem errors.
      const relevant = this["relevant"];
      Object.defineProperty(this, "relevant", {
        value: (file: string | null) => allowHint(directory, file) && relevant(file),
      });
      gated.add(this);
    }
    const state = ensure.wrappedMethod.call(this, targets);
    if (state === "armed") {
      const arm = { directory, targets: this["targets"] };
      arms.push(arm);
      onArm?.(arm);
    }
    return state;
  });
  return { arms, [Symbol.dispose]: () => ensure.restore() };
}
