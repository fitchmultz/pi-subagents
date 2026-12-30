import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { setTimeout as delay } from "node:timers/promises";

export const until = async (
  /** @type {() => boolean | Promise<boolean>} */ predicate,
  /** @type {string} */ why,
) => {
  const deadline = Date.now() + 15000;
  while (!(await predicate())) {
    assert.ok(Date.now() < deadline, why);
    // Poll an actual native/filesystem publication, never elapsed time as proof.
    await delay(20);
  }
};
// Raw OS observation, independent of the controller's process identity reader.
export const processView = (/** @type {number} */ pid) => {
  if (process.platform === "linux") {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    // Fields after comm start at state; pgrp and starttime are stat fields 5 and 22.
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    return { birth: fields[19], group: Number(fields[2]) };
  }
  const fields = spawnSync("ps", ["-p", String(pid), "-o", "lstart=", "-o", "pgid="], {
    encoding: "utf8",
    env: { ...process.env, LC_ALL: "C" },
  })
    .stdout.trim()
    .split(/\s+/);
  return { birth: fields.slice(0, -1).join(" "), group: Number(fields.at(-1)) };
};
// Leave full seconds beyond publication for conservative native birth bounds, including
// Android's elapsed-second/tick uncertainty. Actual birth/group observations follow this wait.
export const nextBirthSecond = () =>
  delay((process.platform === "android" ? 3020 : 2020) - (Date.now() % 1000));
