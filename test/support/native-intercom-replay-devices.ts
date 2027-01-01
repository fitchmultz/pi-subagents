import { once } from "node:events";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import type { TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { registeredSession, waitFor } from "./native-readiness.ts";
import { text } from "./assertions.ts";
import { repo, executeIntercom, type NativeIntercomReplay } from "./native-intercom-replay.ts";

interface StandInDevices {
  readonly fixture: string;
  readonly legacyCli: string;
  readonly legacySendReceipt: (recipient?: string) => void;
  readonly quietRuntime: string;
  readonly farRuntime: string;
  readonly boots: () => string[];
  readonly calls: () => string[];
  readonly requests: (device: string) => string[];
}

type DeviceSessionOptions = Pick<
  NonNullable<Parameters<NativeIntercomReplay["makeSession"]>[2]>,
  "configure" | "hasUI"
>;

export function createReplayDevices({ root, launchBroker, makeSession }: NativeIntercomReplay): {
  readonly standInDevices: (
    t: TestContext,
    options?: { readonly framedReads: true },
  ) => StandInDevices;
  readonly farDevice: (
    t: TestContext,
    devices: StandInDevices,
    name: string,
    options?: DeviceSessionOptions,
  ) => ReturnType<NativeIntercomReplay["makeSession"]>;
} {
  /**
   * A stand-in `ssh` on PATH: it records each call, then runs the remote command line itself, in a
   * real shell, with the caller's stdin and stdout as its pipes.
   */
  function standInDevices(t: TestContext, options?: { readonly framedReads: true }) {
    const fixture = path.join(root, "devices");
    const bin = path.join(fixture, "bin");
    const calls = path.join(fixture, "calls");
    const installed = ".pi/agent/git/github.com/fitchmultz/pi-subagents/dist/pi-intercom";
    const cli = path.join(fixture, "home", installed);
    // Short, like every socket directory. `quiet` is never created, so no broker can run in it.
    const quietRuntime = path.join(text(process.env["PI_INTERCOM_RUNTIME_DIR"]), "quiet");
    const farRuntime = path.join(text(process.env["PI_INTERCOM_RUNTIME_DIR"]), "far");
    for (const directory of [bin, calls, cli, path.join(fixture, "old-home")]) {
      mkdirSync(directory, { recursive: true });
    }
    writeFileSync(path.join(cli, "package.json"), JSON.stringify({ type: "module" }));
    // The installed command of a device: this checkout's source, at the installed path.
    for (const entry of [
      "remote-cli",
      "publish-leads",
      ...(options?.framedReads === true ? ["read-batch"] : []),
    ]) {
      writeFileSync(
        path.join(cli, `${entry}.js`),
        `import ${JSON.stringify(pathToFileURL(path.join(repo, `src/pi-intercom/${entry}.ts`)).href)};\n`,
      );
    }
    const scripts = {
      node: `#!/bin/sh\nprintf '%s\\n' "$PI_INTERCOM_RUNTIME_DIR" >> '${fixture}/boots.log'\nexec '${process.execPath}' "$@"\n`,
      // `down` does not answer. `old` has no command installed.
      // `quiet` runs no broker. `broken` has a socket directory that the command refuses.
      // `far` is a device with its own broker. `drop` and `fade` are `far` behind a connection
      // that is lost while the command runs: `drop` once the device has the request, and
      // `fade` after the first line of its answer.
      ssh: `#!/usr/bin/env bash
# A long printf can use several writes. Publish one complete record per SSH process.
call=$(mktemp -d '${calls}/call.XXXXXXXX') || exit
printf '%s\\n' "$*" > "$call/pending" && mv "$call/pending" "$call/args" || exit
device="\${@: -2:1}"
command="\${@: -1}"
export HOME='${fixture}/home'
case "$device" in
  gated | gated-*)
    trap '' TERM
    printf '%s\\n' "$$" > '${fixture}/'"\${device}.pid"
    while [[ ! -f '${fixture}/'"\${device}.release" ]]; do read -r -t 1 unused || :; done
    ;;
  stalled) read -r unused; exit 255 ;;
  down) echo "ssh: connect to host down port 22: Operation timed out" >&2; exit 255 ;;
  old) export HOME='${fixture}/old-home' ;;
  legacy) export HOME='${fixture}/old-home' PI_INTERCOM_RUNTIME_DIR='${farRuntime}' ;;
  quiet) export PI_INTERCOM_RUNTIME_DIR='${quietRuntime}' ;;
  broken) export PI_INTERCOM_RUNTIME_DIR=relative ;;
  deadline) read -r -t 5 unused; exit 255 ;;
  handed) echo; cat > '${fixture}/handed'; exec sleep 5 ;;
  mobile) export PI_INTERCOM_RUNTIME_DIR='${path.join(text(process.env["PI_INTERCOM_RUNTIME_DIR"]), "local")}' ;;
  offline) test -f '${fixture}/online' || exit 255; export PI_INTERCOM_RUNTIME_DIR='${quietRuntime}' ;;
  far | drop | fade) export PI_INTERCOM_RUNTIME_DIR='${farRuntime}' ;;
esac
if [[ "$command" = *"/publish-leads.js"* ]]; then
  sh -c "$command"
  status=$?
  echo "$device" >> '${fixture}/ended.log'
  exit "$status"
fi
remote() {
  tee -a "${fixture}/request-$device.json" | sh -c "$command" | tee "${fixture}/reply-$device.json"
  local status="\${PIPESTATUS[1]}"
  echo >> "${fixture}/request-$device.json"
  return "$status"
}
# Passes each line on at once, then closes the connection.
lines() {
  local left="$1" line
  while [ "$left" -gt 0 ] && IFS= read -r line; do
    printf '%s\\n' "$line"
    left=$((left - 1))
  done
}
# The line that says the device answers, and for \`fade\` one more.
case "$device" in
  drop) remote | lines 1 ;;
  fade) remote | lines 2 ;;
  *) remote; exit ;;
esac
echo "Connection to $device closed by remote host." >&2
exit 255
`,
    };
    for (const [name, script] of Object.entries(scripts)) {
      writeFileSync(path.join(bin, name), script);
      chmodSync(path.join(bin, name), 0o755);
    }
    const previous = text(process.env["PATH"]);
    process.env["PATH"] = `${bin}:${previous}`;
    t.after(() => {
      process.env["PATH"] = previous;
      rmSync(fixture, { recursive: true, force: true });
    });
    const legacyCli = path.join(fixture, "old-home", installed, "remote-cli.js");
    return {
      fixture,
      legacyCli,
      legacySendReceipt(recipient?: string) {
        mkdirSync(path.dirname(legacyCli), { recursive: true });
        const source = pathToFileURL(path.join(repo, "src/pi-intercom/remote-cli.ts")).href;
        writeFileSync(
          legacyCli,
          `
          const write = process.stdout.write.bind(process.stdout);
          process.stdout.write = (chunk) => {
            const reply = JSON.parse(String(chunk));
            reply.recipient = ${recipient === undefined ? "undefined" : JSON.stringify(recipient)};
            return write(JSON.stringify(reply) + "\\n");
          };
          void import(${JSON.stringify(source)});
          `,
        );
      },
      quietRuntime,
      farRuntime,
      boots: () => {
        const log = path.join(fixture, "boots.log");
        return existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [];
      },
      calls: () =>
        readdirSync(calls).flatMap((call) => {
          const file = path.join(calls, call, "args");
          return existsSync(file) ? [readFileSync(file, "utf8").trimEnd()] : [];
        }),
      /** The requests that `device` was sent, oldest first. */
      requests: (device: string) => {
        const file = path.join(fixture, `request-${device}.json`);
        return existsSync(file)
          ? readFileSync(file, "utf8")
              .split("\n")
              .filter((line) => line !== "")
          : [];
      },
    };
  }

  /** The device `far`: its own broker, and one main named `name` that is connected to it. */
  async function farDevice(
    t: TestContext,
    devices: StandInDevices,
    name: string,
    options: DeviceSessionOptions = {},
  ) {
    let log = "";
    const farBroker = launchBroker(devices.farRuntime, (chunk) => {
      log += text(chunk);
    });
    const home = text(process.env["PI_INTERCOM_RUNTIME_DIR"]);
    try {
      await waitFor(() => log.includes("Intercom broker started"), "the broker of far");
      process.env["PI_INTERCOM_RUNTIME_DIR"] = devices.farRuntime;
      const main = await makeSession(t, name, {
        ...options,
        waitForRegistration: false,
        config: { device: "far", otherDevices: ["home"] },
      });
      await executeIntercom(main, { action: "list" });
      await registeredSession(main.sender, main.session.sessionManager.getSessionId());
      return main;
    } finally {
      process.env["PI_INTERCOM_RUNTIME_DIR"] = home;
      // Registered after the session, so the session leaves before its broker stops.
      t.after(async () => {
        if (farBroker.exitCode === null) {
          const exited = once(farBroker, "exit");
          farBroker.kill("SIGTERM");
          await exited;
        }
      });
    }
  }
  return { standInDevices, farDevice };
}
