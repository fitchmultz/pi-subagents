#!/usr/bin/env node
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";

const workflowDir = ".github/workflows";
const recordPath = ".fitchhub/standards-record.json";
const waiverId = "first-party-release-workflow-main";

const actionPin = /^[^/\s@]+\/[^/\s@]+(?:\/[^/\s@]+)*@[0-9a-f]{40}$/u;
const fleetWorkflow = /^fitchmultz\/\.github\/\.github\/workflows\/[^/\s@]+\.ya?ml@main$/u;
const imagePin = /^[^\s@$"'{}]+@sha256:[0-9a-f]{64}$/u;

// Check the committed image literals and ${VAR:-default} assignments, not runtime overrides.
const shellAssignment = /^([A-Za-z_]\w*)=(.*)$/u;
const imageDefault = /^\$\{[A-Za-z_]\w*:-([^}]+)\}$/u;
const imageVariable = /^\$(?:\{([A-Za-z_]\w*)\}|([A-Za-z_]\w*))$/u;
const assignmentCommands = new Set(["export", "local", "readonly"]);
const commandPrefixes = new Set([
  "!",
  "{",
  "do",
  "elif",
  "else",
  "if",
  "run",
  "then",
  "until",
  "while",
]);
const wrapperOptions = new Map([
  ["exec", new Set(["-a"])],
  ["sudo", new Set(["--chdir", "--group", "--user", "-D", "-g", "-u"])],
]);
const engineOptions = new Set([
  "--config",
  "--connection",
  "--context",
  "--host",
  "--identity",
  "--log-level",
  "--root",
  "--runroot",
  "--storage-driver",
  "--storage-opt",
  "--tlscacert",
  "--tlscert",
  "--tlskey",
  "--url",
  "-c",
  "-H",
]);
const valueOptions = new Set([
  "--add-host",
  "--annotation",
  "--attach",
  "--cap-add",
  "--cap-drop",
  "--cgroupns",
  "--cpu-shares",
  "--cpus",
  "--device",
  "--dns",
  "--entrypoint",
  "--env",
  "--env-file",
  "--hostname",
  "--ipc",
  "--label",
  "--log-driver",
  "--log-opt",
  "--memory",
  "--mount",
  "--name",
  "--network",
  "--pid",
  "--platform",
  "--publish",
  "--pull",
  "--restart",
  "--security-opt",
  "--shm-size",
  "--tmpfs",
  "--ulimit",
  "--user",
  "--uts",
  "--volume",
  "--workdir",
  "-a",
  "-c",
  "-e",
  "-h",
  "-l",
  "-m",
  "-p",
  "-u",
  "-v",
  "-w",
]);

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * @param {unknown} value
 * @returns {value is readonly unknown[]}
 */
function isArray(value) {
  return Array.isArray(value);
}

/**
 * @param {unknown} value
 * @returns {value is string}
 */
function isIsoDate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/u.test(value)) {
    return false;
  }
  const date = new Date(value);
  return !Number.isNaN(date.valueOf()) && date.toISOString().startsWith(value);
}

/** @param {unknown} value */
function isNonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0;
}

/**
 * @param {Record<string, unknown>} waiver
 * @param {string} today
 */
function isCurrentWaiver(waiver, today) {
  const approvedAt = waiver["approvedAt"];
  const expiresOn = waiver["expiresOn"];
  const removalCommand = waiver["removalCommand"];
  return (
    isIsoDate(approvedAt) &&
    approvedAt <= today &&
    (expiresOn === undefined || (isIsoDate(expiresOn) && expiresOn >= today)) &&
    (removalCommand === undefined || isNonEmptyString(removalCommand)) &&
    (expiresOn !== undefined || removalCommand !== undefined)
  );
}

/**
 * @param {unknown} scope
 * @param {string} file
 */
function coversWorkflow(scope, file) {
  if (typeof scope !== "string") {
    return false;
  }
  const normalized = scope.replace(/\/+$/u, "");
  return normalized === "." || file === normalized || file.startsWith(`${normalized}/`);
}

/**
 * @param {unknown} record
 * @param {string} file
 */
function hasReleaseWaiver(record, file) {
  if (!isRecord(record) || !isArray(record["waivers"])) {
    return false;
  }
  const today = new Date().toISOString().slice(0, 10);
  return record["waivers"].some(
    (waiver) =>
      isRecord(waiver) &&
      waiver["id"] === waiverId &&
      waiver["rule"] === "agent-baseline/ci-release-workflow-sha-pin" &&
      coversWorkflow(waiver["scope"], file) &&
      isNonEmptyString(waiver["approvedBy"]) &&
      isNonEmptyString(waiver["reason"]) &&
      isNonEmptyString(waiver["compensatingCheck"]) &&
      isCurrentWaiver(waiver, today),
  );
}

/**
 * @param {Record<string, unknown>} workflow
 * @param {Record<string, unknown>} job
 */
function isReadOnly(workflow, job) {
  const secrets = job["secrets"];
  if (secrets !== undefined && (!isRecord(secrets) || Object.keys(secrets).length > 0)) {
    return false;
  }
  const permissions = job["permissions"] ?? workflow["permissions"];
  // If neither declares permissions, GitHub can inherit write access from repo settings.
  return (
    permissions === "read-all" ||
    (isRecord(permissions) &&
      Object.values(permissions).every((value) => value === "read" || value === "none"))
  );
}

/**
 * @param {unknown} image
 * @param {string} location
 * @param {string[]} errors
 */
function checkImage(image, location, errors) {
  if (typeof image !== "string" || !imagePin.test(image)) {
    errors.push(
      `${location}: pin ${JSON.stringify(image)} to @sha256: followed by 64 lowercase hex characters.`,
    );
  }
}

/**
 * @param {unknown} reference
 * @param {string} location
 * @param {string[]} errors
 */
function checkAction(reference, location, errors) {
  if (
    typeof reference !== "string" ||
    (!reference.startsWith("./") && !actionPin.test(reference))
  ) {
    errors.push(
      `${location}: pin ${JSON.stringify(reference)} to a 40-character lowercase commit SHA.`,
    );
  }
}

/** @param {string} token */
function unquote(token) {
  return token.replace(/^(["'])(.*)\1$/u, "$2");
}

/**
 * @param {string} option
 * @param {Set<string>} options
 */
function takesNextArgument(option, options) {
  if (option.startsWith("--")) {
    return options.has(option);
  }
  // A value-taking short option may appear after boolean options or have an attached value.
  for (let index = 1; index < option.length; index += 1) {
    if (options.has(`-${option.charAt(index)}`)) {
      return index === option.length - 1;
    }
  }
  return false;
}

/**
 * @param {string[]} words
 * @param {number} start
 * @param {Set<string>} options
 */
function skipOptions(words, start, options) {
  let i = start;
  for (; i < words.length; i += 1) {
    const token = unquote(words[i] ?? "");
    if (token === "--") {
      return i + 1;
    }
    if (!token.startsWith("-")) {
      break;
    }
    if (takesNextArgument(token, options)) {
      i += 1;
    }
  }
  return i;
}

/** @param {string[]} words */
function shellImageOperand(words) {
  let i = 0;
  for (; i < words.length;) {
    const word = unquote(words[i] ?? "");
    const options = wrapperOptions.get(word);
    if (options !== undefined) {
      i = skipOptions(words, i + 1, options);
    } else if (commandPrefixes.has(word) || shellAssignment.test(word)) {
      i += 1;
    } else {
      break;
    }
  }
  const engine = unquote(words[i] ?? "");
  if (engine !== "docker" && engine !== "podman") {
    return;
  }
  i = skipOptions(words, i + 1, engineOptions);
  if (words[i] === "container" || words[i] === "image") {
    i += 1;
  }
  if (words[i] !== "run" && words[i] !== "pull" && words[i] !== "create") {
    return;
  }
  return unquote(words[skipOptions(words, i + 1, valueOptions)] ?? "");
}

/** @typedef {{ words: string[], word: string, quote: string }} ShellCommand */

/** @param {ShellCommand} frame */
function finishShellWord(frame) {
  if (frame.word !== "") {
    frame.words.push(frame.word);
    frame.word = "";
  }
}

/**
 * @param {string} quote
 * @param {string} part
 */
function nextShellQuote(quote, part) {
  if (quote === part) {
    return "";
  }
  return quote === "" && (part === "'" || part === '"') ? part : quote;
}

/**
 * Split a logical shell line into commands while keeping quoted arguments together.
 * Substitutions start their own commands, including inside double quotes.
 * @param {string} line
 */
function* shellCommands(line) {
  const parts = line.match(/\$\(|\\.|["'();|&<>#]|\s+|(?:[^\s"'$();|&<>#\\]|\$(?!\())+|\\/gu) ?? [];
  /** @type {ShellCommand[]} */
  const parents = [];
  /** @type {ShellCommand} */
  let frame = { words: [], word: "", quote: "" };
  for (const part of parts) {
    const quote = nextShellQuote(frame.quote, part);
    const separator = /^[();|&<>]$/u.test(part);
    if (part === "$(" && frame.quote !== "'") {
      frame.word += part;
      parents.push(frame);
      frame = { words: [], word: "", quote: "" };
    } else if (frame.quote !== "" || quote !== "") {
      frame.word += part;
      frame.quote = quote;
    } else if (part === "#" && frame.word === "") {
      break;
    } else if (separator || part.trim() === "") {
      finishShellWord(frame);
      if (separator) {
        yield frame.words;
        frame.words = [];
        if (part === ")") {
          frame = parents.pop() ?? frame;
        }
      }
    } else {
      frame.word += part;
    }
  }
  finishShellWord(frame);
  yield frame.words;
}

/** @param {string} source */
function* shellLines(source) {
  const lines = source.split(/\r?\n/u);
  for (let index = 0; index < lines.length; index += 1) {
    const number = index + 1;
    let line = lines[index] ?? "";
    while (line.endsWith("\\") && index + 1 < lines.length) {
      index += 1;
      line = line.slice(0, -1) + (lines[index] ?? "");
    }
    yield { number, line };
  }
}

/**
 * @param {string} source
 * @param {string} file
 * @param {string[]} errors
 */
function checkShellImages(source, file, errors) {
  /** @type {Map<string, {image: string, location: string}>} */
  const variables = new Map();
  for (const { number, line } of shellLines(source)) {
    const location = `${file}:${String(number)}`;
    for (const words of shellCommands(line)) {
      const first = words[0] ?? "";
      const assignment = shellAssignment.exec(
        assignmentCommands.has(first) ? (words[1] ?? "") : first,
      );
      if (assignment !== null) {
        const [, name = "", token = ""] = assignment;
        variables.set(name, { image: unquote(token).replace(imageDefault, "$1"), location });
      }
      const operand = shellImageOperand(words);
      if (operand === undefined) {
        continue;
      }
      const image = operand.replace(imageDefault, "$1");
      const name = image.replace(imageVariable, "$1$2");
      const assigned = name === image ? undefined : variables.get(name);
      if (assigned === undefined) {
        checkImage(image, location, errors);
      } else {
        checkImage(assigned.image, assigned.location, errors);
      }
    }
  }
}

/**
 * @param {unknown} steps
 * @param {string} location
 * @param {string[]} errors
 */
function checkSteps(steps, location, errors) {
  if (!isArray(steps)) {
    return;
  }
  for (const [index, step] of steps.entries()) {
    if (!isRecord(step)) {
      continue;
    }
    const stepLocation = `${location}.steps[${String(index)}]`;
    const action = step["uses"];
    if (typeof action === "string" && action.startsWith("docker://")) {
      checkImage(action.slice("docker://".length), `${stepLocation}.uses`, errors);
    } else if (action !== undefined) {
      checkAction(action, `${stepLocation}.uses`, errors);
    }
    if (typeof step["run"] === "string") {
      checkShellImages(step["run"], `${stepLocation}.run`, errors);
    }
  }
}

/**
 * @param {unknown} workflow
 * @param {string} file
 * @param {string[]} errors
 * @param {{file: string, description: string}[]} waiverCallers
 */
function checkWorkflow(workflow, file, errors, waiverCallers) {
  if (!isRecord(workflow) || !isRecord(workflow["jobs"])) {
    errors.push(`${file}: expected a workflow with a jobs mapping.`);
    return;
  }
  for (const [id, job] of Object.entries(workflow["jobs"])) {
    if (!isRecord(job)) {
      continue;
    }
    const location = `${file}:jobs.${id}`;
    const uses = job["uses"];
    if (typeof uses === "string" && fleetWorkflow.test(uses)) {
      if (!isReadOnly(workflow, job)) {
        waiverCallers.push({ file, description: `${location}.uses (${uses})` });
      }
    } else if (uses !== undefined) {
      checkAction(uses, `${location}.uses`, errors);
    }

    if (job["container"] !== undefined) {
      const container = job["container"];
      checkImage(
        isRecord(container) ? container["image"] : container,
        `${location}.container`,
        errors,
      );
    }
    if (isRecord(job["services"])) {
      for (const [name, service] of Object.entries(job["services"])) {
        checkImage(
          isRecord(service) ? service["image"] : undefined,
          `${location}.services.${name}.image`,
          errors,
        );
      }
    }
    checkSteps(job["steps"], location, errors);
  }
}

function main() {
  /** @type {string[]} */
  const errors = [];
  /** @type {{file: string, description: string}[]} */
  const waiverCallers = [];
  for (const name of readdirSync(workflowDir).sort()) {
    if (/\.ya?ml$/u.test(name)) {
      const file = `${workflowDir}/${name}`;
      const source = readFileSync(file, "utf8");
      try {
        checkWorkflow(parse(source), file, errors, waiverCallers);
      } catch (error) {
        errors.push(`${file}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }
  const scripts = readdirSync("scripts", { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".sh"))
    .map((entry) => join(entry.parentPath, entry.name))
    .sort();
  for (const file of scripts) {
    checkShellImages(readFileSync(file, "utf8"), file, errors);
  }
  if (waiverCallers.length > 0) {
    /** @type {unknown} */
    const record = JSON.parse(readFileSync(recordPath, "utf8"));
    for (const { file, description } of waiverCallers) {
      if (!hasReleaseWaiver(record, file)) {
        errors.push(
          `${description}: pin the workflow to a commit SHA or restore active waiver ${waiverId} in ${recordPath}.`,
        );
      }
    }
  }
  for (const error of errors) {
    console.error(error);
  }
  return errors.length === 0 ? 0 : 1;
}

try {
  process.exitCode = main();
} catch (error) {
  console.error(
    `Could not check workflow pins: ${error instanceof Error ? error.message : String(error)}`,
  );
  process.exitCode = 1;
}
