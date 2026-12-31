import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync, mkdtempDisposableSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { listDeviceLeads, publishDeviceLeads } from "../../src/pi-intercom/devices.ts";
import { shellQuote } from "../../src/pi-intercom/shell-quote.ts";

const android = process.platform === "android";
const realSsh = android ? join(process.env["PREFIX"] ?? "", "bin", "ssh") : "/usr/bin/ssh";
const shell = android ? "/system/bin/sh" : "/bin/sh";

for (const lead of ["read", "stream"]) {
  await test(
    `stopping a private lead ${lead} stops its OpenSSH proxy`,
    { skip: process.platform === "win32" || !existsSync(realSsh), timeout: 5000 },
    async (t) => {
      using fixture = mkdtempDisposableSync(join(android ? tmpdir() : "/tmp", "ic-"));
      const root = fixture.path;
      const socket = join(root, "s");
      const ready = join(root, "ready");
      const marker = join(root, "advanced");
      const args = join(root, "args");
      const proxyPath = join(root, "proxy.cjs");
      const configPath = join(root, "config");
      writeFileSync(
        proxyPath,
        `
const { writeFileSync } = require("node:fs");
const { createConnection } = require("node:net");
writeFileSync(${JSON.stringify(ready)}, String(process.ppid));
const connection = createConnection(${JSON.stringify(socket)});
connection.once("data", () => {
  writeFileSync(${JSON.stringify(marker)}, "proxy ran after SSH stopped");
  connection.end();
});
setTimeout(() => process.exit(0), 4000).unref();
`,
      );
      writeFileSync(
        configPath,
        [
          "Host *",
          "HostName fixture.invalid",
          "IdentityAgent none",
          `ProxyCommand ${shellQuote(process.execPath)} ${shellQuote(proxyPath)}`,
        ].join("\n") + "\n",
      );
      writeFileSync(
        join(root, "ssh"),
        `#!${shell}\nprintf '%s\\n' "$@" > ${shellQuote(args)}\nexec ${shellQuote(realSsh)} -F ${shellQuote(configPath)} "$@"\n`,
        { mode: 0o700 },
      );
      for (const [key, value] of Object.entries({
        HOME: root,
        PATH: root,
        PI_CODING_AGENT_DIR: join(root, "a"),
        PI_INTERCOM_RUNTIME_DIR: join(root, "i"),
        SHELL: shell,
      })) {
        const previous = process.env[key];
        process.env[key] = value;
        t.after(() => {
          if (previous === undefined) {
            delete process.env[key];
          } else {
            process.env[key] = previous;
          }
        });
      }

      await using listener = createServer().listen(socket);
      await once(listener, "listening", { signal: t.signal });
      const connected: Promise<unknown[]> = once(listener, "connection", { signal: t.signal });
      const caller = new AbortController();
      const publisher =
        lead === "stream" ? publishDeviceLeads("peer", "home", () => undefined) : undefined;
      const request = publisher ? publisher.closed : listDeviceLeads("peer", "home", caller.signal);
      let proxy: Socket | undefined;
      try {
        const [connection] = await connected;
        assert.ok(connection instanceof Socket);
        proxy = connection;
        const invocation = readFileSync(args, "utf8");
        assert.match(invocation, /(?:^|\n)-S\nnone\n/u);
        for (const option of ["ControlMaster=no", "ServerAliveInterval=0", "TCPKeepAlive=no"]) {
          assert.ok(invocation.includes(`-o\n${option}\n`), option);
        }
        const ssh = Number(readFileSync(ready, "utf8"));
        assert.ok(Number.isSafeInteger(ssh) && ssh > 1 && ssh !== process.pid);
        process.kill(ssh, 0);
        const proxyClosed = Promise.withResolvers<undefined>();
        connection.once("close", () => proxyClosed.resolve(undefined));
        connection.on("error", () => {
          // The proxy can disappear while the release byte is being written.
        });
        caller.abort();
        publisher?.stop();
        assert.equal(await request, undefined);
        assert.throws(() => process.kill(ssh, 0), { code: "ESRCH" });
        // If the proxy survived, let it run new local work and observe that work before checking.
        if (!connection.destroyed && !connection.writableEnded) {
          connection.end("advance");
        }
        await proxyClosed.promise;
        assert.ok(!existsSync(marker), "the proxy advanced after its SSH process was gone");
      } finally {
        proxy?.destroy();
        caller.abort();
        publisher?.stop();
        await request;
      }
    },
  );
}
