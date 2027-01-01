import { trackDirectoryArms } from "../support/agent-directory-watches.ts";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

/** @param {string} root */
const watchLog = (root) => path.join(root, "lost-hint-watches.jsonl");

/** @param {string} root */
export function installLostWatchHints(root) {
  // Bypass the provider's extension loader to use the actor's actual compiled module instance.
  /** @type {typeof import("../../src/agent/wake.ts")} */
  // oxlint-disable-next-line typescript/no-unsafe-assignment -- QX-004: load the selected runtime artifact with its authoritative source contract.
  const { DirectoryWatch } = createRequire(import.meta.url)("../../dist/agent/wake.js");
  trackDirectoryArms(root, {
    allowHint: () => false,
    watchClass: DirectoryWatch,
    onArm: ({ directory, targets }) => {
      const records = Array.from(
        targets ?? [null],
        (target) => `${JSON.stringify([process.pid, directory, target])}\n`,
      );
      fs.appendFileSync(watchLog(root), records.join(""));
    },
  });
}

/**
 * @param {string} root
 * @param {number} pid
 * @param {string} directory
 * @param {string | null} [target]
 */
export function watchArmed(root, pid, directory, target = null) {
  // Match complete frames for this PID and directory, and the specific file when applicable.
  const file = watchLog(root);
  return (
    fs.existsSync(file) &&
    fs
      .readFileSync(file, "utf8")
      .split("\n")
      .slice(0, -1)
      .includes(JSON.stringify([pid, directory, target]))
  );
}
