import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test as nodeTest } from "node:test";
import { writeMessage } from "../../src/pi-intercom/broker/framing.ts";
import { prepareBrokerSocketPath } from "../../src/pi-intercom/broker/paths.ts";
import { assertDefined, json } from "../support/assertions.ts";
import { deferCleanup } from "../support/cleanup.ts";
import { pidPath, preloadFlags, runNode, startBroker } from "../support/pi-intercom-broker.ts";
import {
  beforeBrokerFrame,
  brokerFrameMatcher,
  brokerGate,
  checkoutBuild,
  configureBrokerArgs,
  configuredUpgrade,
  currentVersion,
  isolateUpgrade,
  release,
  stopReplacement,
} from "../support/pi-intercom-broker-upgrade-fixture.ts";

for (const [cause, expected] of [
  ["timeout", /broker status timed out/i],
  ["close", /closed before reporting.*build/i],
] as const) {
  nodeTest(`a broker status ${cause} does not launch a same-commit replacement`, async (t) => {
    const dir = isolateUpgrade(t);
    const script = release(t, currentVersion, "a".repeat(40));
    const marker = path.join(dir, "replacement-attempt");
    configureBrokerArgs(
      preloadFlags(
        `import {writeFileSync} from 'node:fs'; writeFileSync(${JSON.stringify(marker)}, 'started')`,
      ),
    );
    const old = await startBroker(
      t,
      script,
      preloadFlags(`import {Socket} from 'node:net';
      const isStatusRequest = ${brokerFrameMatcher("broker_status_request")};
      const emit = Socket.prototype.emit;
      Socket.prototype.emit = function(event, frame, ...args) {
        if (event === 'data' && isStatusRequest(frame)) {
          ${cause === "close" ? "this.destroy();" : ""}
          return true;
        }
        return emit.call(this, event, frame, ...args);
      };`),
    );
    await assert.rejects(runNode(process.execPath, [script, "--upgrade"]), expected);
    assert.equal(existsSync(marker), false);
    assert.equal(Number.parseInt(readFileSync(pidPath(), "utf8"), 10), old.pid);
  });
}

for (const upgrade of [false, true]) {
  nodeTest(
    `the incumbent refuses a same-version ${upgrade ? "same-commit upgrade" : "different commit without explicit intent"}`,
    async (t) => {
      isolateUpgrade(t);
      await startBroker(t, release(t, currentVersion, "a".repeat(40)));
      const socket = net.connect(prepareBrokerSocketPath());
      deferCleanup(t, () => {
        socket.destroy();
      });
      await once(socket, "connect");
      let bytes = 0;
      socket.on("data", (frame: Buffer) => {
        bytes += frame.length;
      });
      const closed = once(socket, "close");
      writeMessage(socket, {
        type: "prepare_upgrade",
        version: currentVersion,
        commit: (upgrade ? "a" : "b").repeat(40),
        upgrade,
        pid: process.pid,
        socketPath: path.join(path.dirname(pidPath()), `c${process.pid}`),
        pidTempPath: `${pidPath()}.${process.pid}.tmp`,
      });
      await closed;
      assert.equal(bytes, 0, "incumbent must not send a prepared snapshot");
    },
  );
}

for (const exhaustBudget of [false, true]) {
  nodeTest(
    `same-version upgrade ${exhaustBudget ? "times out at its deadline" : "waits for a delayed successor status"}`,
    async (t) => {
      isolateUpgrade(t);
      const { version, commit } = await checkoutBuild();
      assertDefined(commit);
      const old = await startBroker(
        t,
        release(t, version, (commit[0] === "a" ? "b" : "a").repeat(40)),
      );
      const exited = once(old, "exit");
      const lock = path.join(path.dirname(pidPath()), "broker.spawn.lock");
      const reply = brokerGate(t, "successor status reply");
      const publication = exhaustBudget ? brokerGate(t, "candidate publication ack") : undefined;
      const flags = preloadFlags(
        `import fs from 'node:fs'; ${beforeBrokerFrame("broker_status_reply", reply.pause)}`,
      );
      if (publication !== undefined) {
        flags.push(
          ...preloadFlags(
            `import fs from 'node:fs'; ${beforeBrokerFrame("publication_ack", publication.pause)}`,
          ),
        );
      }
      // A fresh 8s read after spending 2.5s before publication would hit this
      // watchdog instead of reporting the upgrade's own timeout.
      const upgrade = configuredUpgrade(flags, "", 9_750);
      if (publication !== undefined) {
        await publication.reached();
        await delay(2_500);
        publication.resume();
      }
      await reply.reached();
      const pid = Number(readFileSync(reply.marker, "utf8"));
      try {
        assert.notEqual(pid, old.pid);
        assert.equal(Number.parseInt(readFileSync(pidPath(), "utf8"), 10), pid);
        assert.equal(existsSync(lock), false);
        assert.deepEqual(await exited, [0, null]);
        if (exhaustBudget) {
          await assert.rejects(upgrade, /Broker status timed out/);
        } else {
          await delay(1_250); // The successor already has the real request.
        }
      } finally {
        reply.resume();
        stopReplacement(t, pid);
      }
      if (!exhaustBudget) {
        assert.deepEqual(json((await upgrade).stdout), {
          status: "upgraded",
          previousVersion: version,
          version,
          commit,
          root: process.cwd(),
          pid,
        });
      }
    },
  );
}
