import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { watchDarwin } from "../../src/agent/darwin-watch.ts";
import { waitFor } from "../support/native-readiness.ts";

const darwin = { skip: process.platform !== "darwin" };

function fixture(t: TestContext): string {
  const root = fs.mkdtempDisposableSync(join(homedir(), "dw-"));
  t.after(() => root.remove());
  const forbidden = t.mock.method(fs, "watch", () => assert.fail("Darwin must not use fs.watch"));
  syncBuiltinESMExports();
  t.after(() => {
    forbidden.mock.restore();
    syncBuiltinESMExports();
  });
  return root.path;
}

function observe(t: TestContext, directory: string, targets?: ReadonlySet<string>) {
  const hints: Array<string | null> = [];
  const watch = watchDarwin(
    directory,
    targets,
    (file) => hints.push(file),
    () => assert.fail("Darwin watch failed"),
  );
  t.after(() => watch.close());
  return { hints, watch };
}

await test(
  "Darwin exact watches see immediate creation, writes, replacement, and removal",
  darwin,
  async (t) => {
    const directory = fixture(t);
    const file = join(directory, "result.json");
    const never = join(directory, "not-published.json");
    const pending = join(directory, "pending");
    fs.mkdirSync(pending);
    const { hints, watch } = observe(t, directory, new Set([file, never, pending]));

    const changed = async (expected: string, action: () => void, label: string): Promise<void> => {
      const before = hints.length;
      action();
      await waitFor(() => hints.slice(before).includes(expected), label);
    };
    await changed("result.json", () => fs.writeFileSync(file, "old"), "first publication");
    await changed("result.json", () => fs.writeFileSync(file, "new"), "same-size in-place write");
    await changed(
      "result.json",
      () => {
        const staged = join(directory, "untracked-tmp");
        fs.writeFileSync(staged, "new");
        fs.renameSync(staged, file);
      },
      "atomic replacement",
    );
    await changed(
      "result.json",
      () => fs.writeFileSync(file, "edit"),
      "write to replacement vnode",
    );
    await changed("result.json", () => fs.unlinkSync(file), "deletion");
    await changed("result.json", () => fs.writeFileSync(file, "again"), "creation after deletion");
    await changed(
      "pending",
      () => fs.writeFileSync(join(pending, "claim"), ""),
      "indexed directory entry",
    );
    assert.ok(hints.every((name) => name === "result.json" || name === "pending"));

    const witness = observe(t, directory, new Set([file]));
    watch.close();
    const last = hints.length;
    fs.writeFileSync(file, "closed");
    await waitFor(() => witness.hints.includes("result.json"), "independent watch observes write");
    assert.equal(hints.length, last);
  },
);

await test(
  "Darwin watches both a Unix socket and direct directory membership",
  darwin,
  async (t) => {
    const directory = fixture(t);
    const socket = join(directory, "hub.sock");
    const server = createServer();
    t.after(() => {
      if (server.listening) {
        server.close();
      }
    });
    server.listen(socket);
    await once(server, "listening");
    const scoped = observe(t, directory, new Set([socket]));
    const coarse = observe(t, directory);

    server.close();
    await once(server, "close");
    await waitFor(
      () => scoped.hints.includes("hub.sock") && coarse.hints.includes(null),
      "existing socket removal",
    );
    scoped.hints.length = 0;
    coarse.hints.length = 0;
    const armedWhileMissing = observe(t, directory, new Set([socket]));
    server.listen(socket);
    await once(server, "listening");
    await waitFor(
      () =>
        scoped.hints.includes("hub.sock") &&
        coarse.hints.includes(null) &&
        armedWhileMissing.hints.includes("hub.sock"),
      "socket creation after arming the missing path",
    );
    armedWhileMissing.hints.length = 0;
    server.close();
    await once(server, "close");
    await waitFor(
      () => armedWhileMissing.hints.includes("hub.sock"),
      "removal after socket rebind",
    );
    assert.ok([...scoped.hints, ...armedWhileMissing.hints].every((name) => name === "hub.sock"));
    assert.ok(coarse.hints.every((name) => name === null));
  },
);

await test("Darwin coarse watches rearm across directory replacement", darwin, async (t) => {
  const root = fixture(t);
  const directory = join(root, "actor");
  fs.mkdirSync(directory);
  const { hints } = observe(t, directory);

  fs.renameSync(directory, join(root, "old"));
  fs.mkdirSync(directory);
  await waitFor(() => hints.length > 0, "directory replacement");
  assert.deepEqual(new Set(hints), new Set([null]));
  hints.length = 0;
  fs.writeFileSync(join(directory, "inbox"), "");
  await waitFor(() => hints.length > 0, "entry added in replacement directory");
  assert.deepEqual(new Set(hints), new Set([null]));
});
