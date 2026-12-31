#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { randomBytes, X509Certificate } from "node:crypto";
import {
  closeSync,
  constants,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, resolve, join } from "node:path";
import { parseArgs } from "node:util";

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * @param {string | undefined} value
 * @returns {value is string}
 */
function hasValue(value) {
  return value !== undefined && value !== "";
}

/** @param {(string | undefined)[]} values */
function firstValue(values) {
  for (const value of values) {
    if (hasValue(value)) {
      return value;
    }
  }
  return;
}

/**
 * @param {{ name: string }} client
 * @param {string} name
 */
function sameName(client, name) {
  return client.name.toLowerCase() === name.toLowerCase();
}

function errorMessage(/** @type {unknown} */ error) {
  return error instanceof Error ? error.message : JSON.stringify(error);
}

function help() {
  console.log(`Usage: node scripts/intercom-bridge-credentials.mjs <init|issue|revoke|renew-server> DIR [NAME] [--cwd PATH] [--port N] [--days N]

init    Create a new private CA, loopback server certificate and grok-bot credential.
issue   Issue a fresh client certificate; preserve local identity policies.
revoke  Remove the named client from the allowlist. Does not delete saved credentials.
renew-server  Renew the loopback server key/certificate using the same CA; preserve clients.

Options: --cwd PATH  Local project identity for init/issue (default: current directory)
         --port N    Loopback bridge port for init (default: 9443)
         --days N    Certificate validity (1–3650; client default: 7, renew-server: 365)
         -h, --help  Show help
Environment: OPENSSL  OpenSSL executable (default: openssl; requires -addext support)

Examples:
  node scripts/intercom-bridge-credentials.mjs init ~/.pi/intercom-bridge --cwd "$PWD"
  node scripts/intercom-bridge-credentials.mjs issue ~/.pi/intercom-bridge grok-bot
  node scripts/intercom-bridge-credentials.mjs revoke ~/.pi/intercom-bridge grok-bot

After issue/revoke, send SIGHUP to the helper PID to activate the allowlist.
After renew-server, restart only the helper; existing client credentials remain valid.
Rotation/revocation disconnects that identity and denies restored presence and future wakes.
Concurrent credential commands fail rather than overwrite each other's authorization.
After a crashed command, inspect DIR/.credentials.lock/owner and remove that lock
only after confirming its process has stopped.
Exit: 0 success, 1 filesystem/OpenSSL failure, 2 invalid arguments.
Never transfer ca.key or server.key to the remote host.`);
}

function privatePath(/** @type {string} */ path, /** @type {boolean} */ directory = false) {
  const st = lstatSync(path);
  const uid = process.getuid?.();
  if (
    uid === undefined ||
    st.isSymbolicLink() ||
    !(directory ? st.isDirectory() : st.isFile()) ||
    st.uid !== uid ||
    (st.mode & 0o077) !== 0
  ) {
    throw new Error(`Expected an owned, private ${directory ? "directory" : "file"}: ${path}`);
  }
}

// This operator script also runs directly from an unbuilt checkout.
function flush(/** @type {string} */ path, directory = false) {
  const fd = openSync(
    path,
    constants.O_RDONLY | (directory ? constants.O_DIRECTORY : constants.O_NOFOLLOW),
  );
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function atomicConfig(/** @type {string} */ path, /** @type {unknown} */ config) {
  const temp = `${path}.${randomBytes(8).toString("hex")}.tmp`;
  try {
    writeFileSync(temp, `${JSON.stringify(config, null, 2)}\n`, {
      mode: 0o600,
      flag: "wx",
      flush: true,
    });
    // New credential filenames must be durable before the config can point at them.
    flush(dirname(path), true);
    renameSync(temp, path);
  } catch (error) {
    try {
      rmSync(temp, { force: true });
    } catch (cleanupError) {
      console.error(`Could not remove ${temp}: ${errorMessage(cleanupError)}`);
    }
    throw error;
  }
}

function publishIssuedCredential(
  /** @type {string} */ path,
  /** @type {unknown} */ config,
  /** @type {{ cert: string, key: string }} */ issued,
) {
  try {
    atomicConfig(path, config);
  } catch (error) {
    for (const file of [issued.cert, issued.key]) {
      try {
        unlinkSync(file);
      } catch (cleanupError) {
        console.error(`Could not remove ${file}: ${errorMessage(cleanupError)}`);
      }
    }
    throw error;
  }
  // A post-rename sync failure must never remove files the visible config references.
  flush(dirname(path), true);
}

function releaseLock(/** @type {string} */ lock, /** @type {boolean} */ failed) {
  try {
    rmSync(join(lock, "owner"), { force: true });
    rmdirSync(lock);
  } catch (error) {
    if (!failed) {
      throw error;
    }
    console.error(`Could not release ${lock}: ${errorMessage(error)}`);
  }
}

/** @param {string[]} args */
function openssl(...args) {
  const opensslBin = process.env["OPENSSL"];
  execFileSync(opensslBin !== undefined && opensslBin !== "" ? opensslBin : "openssl", args, {
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 30000,
  });
}

function key(/** @type {string} */ path) {
  openssl("ecparam", "-name", "prime256v1", "-genkey", "-noout", "-out", path);
  privatePath(path);
  flush(path);
}

function issueCertificate(
  /** @type {string} */ dir,
  /** @type {string} */ stem,
  /** @type {string} */ name,
  /** @type {{ server?: boolean, days?: number }} */ { server = false, days = 7 } = {},
) {
  const keyPath = join(dir, `${stem}.key`);
  const certPath = join(dir, `${stem}.crt`);
  const csrPath = join(dir, `${stem}.csr`);
  const extPath = join(dir, `${stem}.ext`);
  try {
    key(keyPath);
    openssl("req", "-new", "-key", keyPath, "-subj", `/CN=${name}`, "-out", csrPath);
    writeFileSync(
      extPath,
      `basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=${server ? "serverAuth" : "clientAuth"}\n${server ? "subjectAltName=DNS:localhost,IP:127.0.0.1\n" : ""}`,
      { mode: 0o600, flag: "wx" },
    );
    openssl(
      "x509",
      "-req",
      "-in",
      csrPath,
      "-CA",
      join(dir, "ca.crt"),
      "-CAkey",
      join(dir, "ca.key"),
      "-set_serial",
      `0x${randomBytes(16).toString("hex")}`,
      "-days",
      String(days),
      "-sha256",
      "-extfile",
      extPath,
      "-out",
      certPath,
    );
    const cert = new X509Certificate(readFileSync(certPath));
    flush(certPath);
    return {
      cert: certPath,
      key: keyPath,
      fingerprint256: cert.fingerprint256,
      expires: cert.validTo,
    };
  } catch (error) {
    rmSync(keyPath, { force: true });
    rmSync(certPath, { force: true });
    throw error;
  } finally {
    rmSync(csrPath, { force: true });
    rmSync(extPath, { force: true });
  }
}

function readConfig(/** @type {string} */ path) {
  /** @type {unknown} */
  const config = JSON.parse(readFileSync(path, "utf8"));
  if (!isRecord(config) || !Array.isArray(config["clients"]) || typeof config["ca"] !== "string") {
    throw new Error("Invalid clients allowlist.");
  }
  /** @type {(Record<string, unknown> & { name: string, cwd: string, fingerprint256: string })[]} */
  const clients = [];
  for (const client of config["clients"]) {
    if (
      !isRecord(client) ||
      typeof client["name"] !== "string" ||
      typeof client["cwd"] !== "string" ||
      typeof client["fingerprint256"] !== "string"
    ) {
      throw new Error("Invalid client identity.");
    }
    const entry = {
      ...client,
      name: client["name"],
      cwd: client["cwd"],
      fingerprint256: client["fingerprint256"],
    };
    const existing = clients.findIndex((candidate) => sameName(candidate, entry.name));
    if (existing === -1) {
      clients.push(entry);
    } else {
      clients[existing] = entry;
    }
  }
  /** @type {Record<string, unknown> & { ca: string, clients: typeof clients }} */
  const validated = { ...config, ca: config["ca"], clients };
  return validated;
}

let args;
let port;
let certificateDays;
try {
  args = parseArgs({
    allowPositionals: true,
    options: {
      help: { type: "boolean", short: "h" },
      cwd: { type: "string" },
      port: { type: "string" },
      days: { type: "string" },
    },
  });
  if (args.values.help === true) {
    help();
    process.exit(0);
  }
  const [action = "", dir = "", name] = args.positionals;
  const cwdArg = args.values.cwd;
  const portArg = args.values.port;
  const daysArg = args.values.days;
  if (
    (portArg !== undefined && !/^(0|[1-9]\d{0,4})$/.test(portArg)) ||
    (daysArg !== undefined && !/^[1-9]\d{0,3}$/.test(daysArg))
  ) {
    throw new Error("Invalid arguments; use --help.");
  }
  port = portArg === undefined ? 9443 : Number(portArg);
  const defaultDays = action === "renew-server" ? 365 : 7;
  certificateDays = daysArg === undefined ? defaultDays : Number(daysArg);
  if (
    !["init", "issue", "revoke", "renew-server"].includes(action) ||
    dir === "" ||
    args.positionals.length > 3 ||
    (["issue", "revoke"].includes(action) && !hasValue(name)) ||
    (action === "renew-server" && (hasValue(name) || hasValue(cwdArg))) ||
    (hasValue(name) && !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(name)) ||
    (action === "revoke" && (hasValue(cwdArg) || hasValue(daysArg))) ||
    (action !== "init" && portArg !== undefined) ||
    port > 65535 ||
    certificateDays > 3650
  ) {
    throw new Error("Invalid arguments; use --help.");
  }
} catch (error) {
  console.error(errorMessage(error));
  process.exit(2);
}

/** @type {string | undefined} */ let lock;
/** @type {string | undefined} */ let createdDir;
let committed = false;
let failed = false;
try {
  process.umask(0o077);
  const [action, rawDir, suppliedName] = args.positionals;
  if (rawDir === undefined) {
    throw new Error("A directory argument is required.");
  }
  const dir = resolve(rawDir);
  const name = hasValue(suppliedName) ? suppliedName : "grok-bot";
  const configPath = join(dir, "config.json");
  let config;
  if (action === "init") {
    // Never overwrite a CA.
    mkdirSync(dir, { mode: 0o700 });
    createdDir = dir;
  }
  privatePath(dir, true);
  const lockPath = join(dir, ".credentials.lock");
  try {
    mkdirSync(lockPath, { mode: 0o700 });
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "EEXIST") {
      throw new Error(
        `Another credential command holds ${lockPath}; inspect its owner before retrying.`,
        { cause: error },
      );
    }
    throw error;
  }
  lock = lockPath;
  writeFileSync(join(lock, "owner"), `${process.pid}\n`, { mode: 0o600, flag: "wx" });
  if (action === "init") {
    key(join(dir, "ca.key"));
    openssl(
      "req",
      "-new",
      "-x509",
      "-key",
      join(dir, "ca.key"),
      "-days",
      "3650",
      "-sha256",
      "-subj",
      "/CN=Pi Intercom Bridge CA",
      "-addext",
      "basicConstraints=critical,CA:TRUE,pathlen:0",
      "-addext",
      "keyUsage=critical,keyCertSign,cRLSign",
      "-out",
      join(dir, "ca.crt"),
    );
    flush(join(dir, "ca.crt"));
    const server = issueCertificate(dir, "server", "localhost", { server: true, days: 365 });
    config = {
      port,
      ca: join(dir, "ca.crt"),
      cert: server.cert,
      key: server.key,
      clients: [],
    };
  } else {
    privatePath(dir, true);
    privatePath(configPath);
    config = readConfig(configPath);
  }
  if (action === "revoke") {
    if (!config.clients.some((client) => sameName(client, name))) {
      throw new Error(`No authorized client named ${name}.`);
    }
    config.clients = config.clients.filter((client) => !sameName(client, name));
    atomicConfig(configPath, config);
    flush(dir, true);
    console.log(
      JSON.stringify({ revoked: name, config: configPath, next: "Send SIGHUP to the helper PID." }),
    );
  } else if (action === "renew-server") {
    privatePath(join(dir, "ca.key"));
    const server = issueCertificate(dir, `server-${randomBytes(8).toString("hex")}`, "localhost", {
      server: true,
      days: certificateDays,
    });
    config["cert"] = server.cert;
    config["key"] = server.key;
    publishIssuedCredential(configPath, config, server);
    console.log(
      JSON.stringify({
        renewed: "server",
        ...server,
        ca: config.ca,
        config: configPath,
        next: "Restart only this helper; client keys and CA are unchanged.",
      }),
    );
  } else {
    privatePath(join(dir, "ca.key"));
    const credential = issueCertificate(dir, `${name}-${randomBytes(8).toString("hex")}`, name, {
      days: certificateDays,
    });
    const previous = config.clients.find((client) => sameName(client, name));
    config.clients = config.clients.filter((client) => !sameName(client, name));
    config.clients.push({
      ...previous,
      fingerprint256: credential.fingerprint256,
      name,
      cwd: resolve(firstValue([args.values.cwd, previous?.cwd]) ?? process.cwd()),
    });
    if (action === "init") {
      atomicConfig(configPath, config);
      committed = true;
      flush(dir, true);
      flush(dirname(dir), true);
    } else {
      publishIssuedCredential(configPath, config, credential);
    }
    console.log(
      JSON.stringify({
        name,
        ...credential,
        ca: config.ca,
        config: configPath,
        next: "Transfer only client cert/key and ca.crt; reload helper allowlist with SIGHUP.",
      }),
    );
  }
} catch (error) {
  failed = true;
  console.error(errorMessage(error));
  process.exitCode = 1;
} finally {
  if (createdDir !== undefined && !committed) {
    try {
      rmSync(createdDir, { recursive: true, force: true });
      lock = undefined;
    } catch (error) {
      console.error(`Could not remove ${createdDir}: ${errorMessage(error)}`);
    }
  }
  if (lock !== undefined) {
    releaseLock(lock, failed);
  }
}
