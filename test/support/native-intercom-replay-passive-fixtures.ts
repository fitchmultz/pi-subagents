import assert from "node:assert/strict";
import { ChildProcess } from "node:child_process";
import { hash, randomUUID } from "node:crypto";
import { channel as diagnosticChannel } from "node:diagnostics_channel";
import { once } from "node:events";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import net from "node:net";
import type { TestContext } from "node:test";
import { DeviceLeads } from "../../src/pi-intercom/broker/device-leads.ts";
import type { ActiveLead } from "../../src/pi-intercom/broker/parked.ts";
import { waitFor } from "./native-readiness.ts";
import { record, text } from "./assertions.ts";
import { IntercomClient } from "../../src/pi-intercom/broker/client.ts";
import { createReplayDevices } from "./native-intercom-replay-devices.ts";
import type { NativeIntercomReplay } from "./native-intercom-replay.ts";

export function createPassiveReplayFixtures(
  fixture: NativeIntercomReplay,
): (t: TestContext) => ReturnType<typeof publicationFixture> {
  return (t) => publicationFixture(t, fixture);
}

function publicationFixture(t: TestContext, fixture: NativeIntercomReplay) {
  const { root, agentDir, launchBroker } = fixture;
  const { standInDevices } = createReplayDevices(fixture);
  const configPath = path.join(agentDir, "intercom/config.json");

  const original = text(process.env["PI_INTERCOM_RUNTIME_DIR"]);
  mkdirSync(path.dirname(configPath), { recursive: true });
  const brokers: ChildProcess[] = [];
  const clients: IntercomClient[] = [];
  t.after(async () => {
    rmSync(configPath, { force: true });
    for (const client of clients) {
      await client.disconnect();
    }
    for (const child of brokers) {
      if (child.exitCode === null && child.signalCode === null) {
        const exited = once(child, "exit");
        child.kill();
        await exited;
      }
    }
  });
  const devices = standInDevices(t);
  const startDevice = async (runtime: string, config: object) => {
    let log = "";
    const profile = path.join(devices.fixture, path.basename(runtime));
    const profileFile = path.join(profile, "intercom/config.json");
    mkdirSync(path.join(profile, "intercom"), { recursive: true });
    writeFileSync(profileFile, JSON.stringify(config));
    const child = launchBroker(
      runtime,
      (chunk) => {
        log += text(chunk);
      },
      profile,
    );
    brokers.push(child);
    await waitFor(() => log.includes("Intercom broker started"), "isolated device broker");
    async function connect(peer: IntercomClient, ...args: Parameters<IntercomClient["connect"]>) {
      const previous = text(process.env["PI_INTERCOM_RUNTIME_DIR"]);
      process.env["PI_INTERCOM_RUNTIME_DIR"] = runtime;
      try {
        await peer.connect(...args);
      } finally {
        process.env["PI_INTERCOM_RUNTIME_DIR"] = previous;
      }
    }
    const client = new IntercomClient();
    clients.push(client);
    const registration = { name: "main", cwd: root, model: "fixture", incarnation: randomUUID() };
    await connect(client, registration);
    return { client, child, registration, profileFile, connect };
  };
  const receiver = (passiveDevices: readonly string[] = ["mobile"]) =>
    startDevice(devices.farRuntime, {
      device: "far",
      otherDevices: ["mobile"],
      passiveDevices,
    });
  const sender = (
    runtime = "local",
    passiveDevices: readonly string[] = [],
    otherDevices = ["far"],
  ) =>
    startDevice(path.join(original, runtime), {
      device: "mobile",
      otherDevices,
      passiveDevices,
      publishLeads: true,
    });
  const work = {
    leadPaths: ["private.ts"],
    leadSignals: { refs: [hash("sha256", "MOB-421", "hex")], dependencies: [] },
  };
  const watch = { ...work, leadDevices: ["mobile"] };
  const change = async (
    client: IntercomClient,
    act: () => void | Promise<void>,
    expected: string[],
  ) => {
    const signal = AbortSignal.timeout(5000);
    const changed = once(client, "project_changed", { signal });
    await act();
    await changed;
    const rows = await client.projectLeads(false);
    assert.deepEqual(
      rows?.map((row) => row.name),
      expected,
    );
    assert.ok(rows.every((row) => row.id.endsWith("@mobile")));
  };
  const reader = {
    lead: { signals: work.leadSignals, devices: watch.leadDevices, paths: work.leadPaths },
  };
  return {
    receiver,
    sender,
    work,
    watch,
    change,
    devices,
    reader,
    localDevice: (config: object) => localDevice(reader.lead, config),
    passiveReceiver: (passive = "mobile") => {
      writeFileSync(
        configPath,
        JSON.stringify({ device: "far", otherDevices: ["mobile"], passiveDevices: [passive] }),
      );
      const leads = new DeviceLeads(new Map());
      t.after(() => leads.stop());
      return leads;
    },
  };

  async function localDevice(lead: ActiveLead, config: object) {
    writeFileSync(configPath, JSON.stringify(config));
    const endpoint = path.join(original, "local-test.sock");
    const server = await listenLeadSocket(endpoint);
    const accepted = once(server, "connection");
    const client = net.connect(endpoint);
    const socket: unknown = (await accepted)[0];
    assert.ok(socket instanceof net.Socket);
    const peer: {
      lead: typeof lead | undefined;
      socket: net.Socket;
      info: { id: string; cwd: string; model: string; name: string };
      parking: boolean;
      wakeResults: boolean;
      wakeNotices: boolean;
      lastMessages: boolean;
      receiptReads: boolean;
    } = {
      lead,
      socket,
      info: { id: "local", cwd: root, model: "fixture", name: "first" },
      parking: false,
      wakeResults: false,
      wakeNotices: false,
      lastMessages: false,
      receiptReads: false,
    };
    const leads = new DeviceLeads(new Map([["local", peer]]));
    t.after(async () => {
      leads.stop();
      client.destroy();
      socket.destroy();
      await server[Symbol.asyncDispose]();
      rmSync(endpoint, { force: true });
    });
    return { peer, leads, file: configPath, reader: client };
  }
}

export async function listenLeadSocket(endpoint: string): Promise<net.Server> {
  mkdirSync(path.dirname(endpoint), { recursive: true });
  const server = net.createServer();
  await once(server.listen(endpoint), "listening");
  return server;
}

export function observeDeviceProcesses(t: TestContext): Promise<unknown>[] {
  const children: Promise<unknown>[] = [];
  const spawned = (message: unknown) => {
    const child = record(message)["process"];
    assert.ok(child instanceof ChildProcess);
    children.push(once(child, "close"));
  };
  const processes = diagnosticChannel("child_process");
  processes.subscribe(spawned);
  t.after(() => {
    processes.unsubscribe(spawned);
  });
  return children;
}
