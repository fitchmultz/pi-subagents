#!/usr/bin/env node
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";

const workflowDir = ".github/workflows";
const sharedOwner = "fitchmultz/.github";
const sharedOwnerPrefix = `${sharedOwner}/`;

const commitSha = /^[0-9a-f]{40}$/u;
const actionPin = /^[^/\s@]+\/[^/\s@]+(?:\/[^/\s@]+)*@[0-9a-f]{40}$/u;
const sharedOwnerPin = /^fitchmultz\/\.github\/[^/\s@]+(?:\/[^/\s@]+)*@([0-9a-f]{40})$/u;
const noOverrideWorkflow =
  /^fitchmultz\/\.github\/\.github\/workflows\/npm-release-(?:plan|bump)\.ya?ml@/u;
const checkoutAction = /^actions\/checkout@/u;
const needsAutomationRef = /^\$\{\{\s*needs\.([A-Za-z_][\w-]*)\.outputs\.automation-ref\s*\}\}$/u;
const inputsAutomationRef = /^\$\{\{\s*inputs\.automation-ref\s*\}\}$/u;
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
 * @typedef {{ sha: string, location: string }} SharedPin
 * @typedef {{
 *   jobs: Record<string, unknown>,
 *   job: Record<string, unknown>,
 *   hasAutomationRefInput: boolean,
 * }} JobContext
 */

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

/** @param {string} reference */
function isSafeLocalReference(reference) {
  if (!reference.startsWith("./")) {
    return false;
  }
  const parts = reference.slice(2).split("/");
  return parts.length > 0 && !parts.includes("..") && !parts.includes("");
}

/**
 * @param {unknown} reference
 * @param {string} location
 * @param {string[]} errors
 */
function checkAction(reference, location, errors) {
  if (
    typeof reference !== "string" ||
    (!isSafeLocalReference(reference) && !actionPin.test(reference))
  ) {
    errors.push(
      `${location}: pin ${JSON.stringify(reference)} to a 40-character lowercase commit SHA.`,
    );
  }
}

/**
 * GitHub folds owner/repository case, but paths and refs must stay exact.
 * @param {string} reference
 */
function normalizeRepository(reference) {
  return reference.replace(/^[\w-]+\/[^/\s@]+/u, (repository) => repository.toLowerCase());
}

/** @param {string} reference */
function sharedPinSha(reference) {
  return sharedOwnerPin.exec(reference)?.[1];
}

/**
 * @param {Record<string, unknown>} workflow
 * @param {string} name
 */
function hasWorkflowCallInput(workflow, name) {
  const trigger = workflow["on"];
  if (!isRecord(trigger)) {
    return false;
  }
  const call = trigger["workflow_call"];
  if (!isRecord(call)) {
    return false;
  }
  const inputs = call["inputs"];
  return actionInput(inputs, name) !== undefined;
}

/**
 * Only Actions input names are case-insensitive, not arbitrary YAML keys.
 * @param {unknown} inputs
 * @param {string} name
 */
function actionInput(inputs, name) {
  if (!isRecord(inputs)) {
    return;
  }
  return Object.entries(inputs).find(([key]) => key.toLowerCase() === name)?.[1];
}

/**
 * @param {JobContext} context
 * @param {string} id
 */
function resolvesAutomation({ jobs, job }, id) {
  const needs = job["needs"];
  if (needs !== id && !(isArray(needs) && needs.includes(id))) {
    return false;
  }
  const source = jobs[id];
  const uses = isRecord(source) ? source["uses"] : undefined;
  return (
    typeof uses === "string" &&
    /^fitchmultz\/\.github\/\.github\/workflows\/(?:resolve-hosts|npm-release-plan)\.yml@[0-9a-f]{40}$/u.test(
      normalizeRepository(uses),
    )
  );
}

/**
 * @param {unknown} value
 * @param {string} location
 * @param {JobContext} context
 * @param {boolean} allowWorkflowInput
 * @param {string[]} errors
 * @param {SharedPin[]} sharedPins
 */
function checkAutomationRefValue(value, location, context, allowWorkflowInput, errors, sharedPins) {
  if (typeof value !== "string") {
    errors.push(
      `${location}: pin ${sharedOwner} ref to an aligned 40-character lowercase commit SHA or resolved automation-ref output (no moving ref).`,
    );
    return;
  }
  if (commitSha.test(value)) {
    sharedPins.push({ sha: value, location });
    return;
  }
  const fromNeeds = needsAutomationRef.exec(value)?.[1];
  if (fromNeeds !== undefined && resolvesAutomation(context, fromNeeds)) {
    return;
  }
  if (allowWorkflowInput && context.hasAutomationRefInput && inputsAutomationRef.test(value)) {
    return;
  }
  errors.push(
    `${location}: pin ${sharedOwner} ref (${JSON.stringify(value)}) to an aligned 40-character lowercase commit SHA or resolved automation-ref output (no moving ref).`,
  );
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
 * @param {Record<string, unknown>} step
 * @param {string} stepLocation
 * @param {JobContext} context
 * @param {string[]} errors
 * @param {SharedPin[]} sharedPins
 */
function checkSharedStep(step, stepLocation, context, errors, sharedPins) {
  const reference = step["uses"];
  if (typeof reference !== "string") {
    return;
  }
  const action = normalizeRepository(reference);
  if (action.startsWith(sharedOwnerPrefix)) {
    const sha = sharedPinSha(action);
    if (sha !== undefined) {
      sharedPins.push({ sha, location: `${stepLocation}.uses` });
    }
    return;
  }
  if (!checkoutAction.test(action)) {
    return;
  }
  const inputs = step["with"];
  const repository = actionInput(inputs, "repository");
  if (typeof repository === "string" && repository.trim().toLowerCase() === sharedOwner) {
    checkAutomationRefValue(
      actionInput(inputs, "ref"),
      `${stepLocation}.with.ref`,
      context,
      false,
      errors,
      sharedPins,
    );
  }
}

/**
 * @param {unknown} steps
 * @param {string} location
 * @param {JobContext} context
 * @param {string[]} errors
 * @param {SharedPin[]} sharedPins
 */
function checkSteps(steps, location, context, errors, sharedPins) {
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
    checkSharedStep(step, stepLocation, context, errors, sharedPins);
    if (typeof step["run"] === "string") {
      checkShellImages(step["run"], `${stepLocation}.run`, errors);
    }
  }
}

/**
 * @param {Record<string, unknown>} job
 * @param {string} location
 * @param {JobContext} context
 * @param {string[]} errors
 * @param {SharedPin[]} sharedPins
 */
function checkJobUses(job, location, context, errors, sharedPins) {
  const reference = job["uses"];
  if (reference === undefined) {
    return;
  }
  checkAction(reference, `${location}.uses`, errors);
  if (typeof reference !== "string") {
    return;
  }
  const uses = normalizeRepository(reference);
  const isShared = uses.startsWith(sharedOwnerPrefix);
  if (isShared) {
    const sha = sharedPinSha(uses);
    if (sha !== undefined) {
      sharedPins.push({ sha, location: `${location}.uses` });
    }
  }
  const automationRef = actionInput(job["with"], "automation-ref");
  if (automationRef === undefined) {
    return;
  }
  if (isShared && noOverrideWorkflow.test(uses)) {
    errors.push(
      `${location}.with.automation-ref: do not override automation-ref on plan or bump calls.`,
    );
    return;
  }
  if (isShared || isSafeLocalReference(uses)) {
    checkAutomationRefValue(
      automationRef,
      `${location}.with.automation-ref`,
      context,
      uses.startsWith(`${sharedOwnerPrefix}.github/workflows/resolve-hosts.yml@`),
      errors,
      sharedPins,
    );
  }
}

/**
 * @param {unknown} workflow
 * @param {string} file
 * @param {string[]} errors
 * @param {SharedPin[]} sharedPins
 */
function checkWorkflow(workflow, file, errors, sharedPins) {
  if (!isRecord(workflow) || !isRecord(workflow["jobs"])) {
    errors.push(`${file}: expected a workflow with a jobs mapping.`);
    return;
  }
  const jobs = workflow["jobs"];
  const hasAutomationRefInput = hasWorkflowCallInput(workflow, "automation-ref");
  for (const [id, job] of Object.entries(jobs)) {
    if (!isRecord(job)) {
      continue;
    }
    const location = `${file}:jobs.${id}`;
    /** @type {JobContext} */
    const context = { jobs, job, hasAutomationRefInput };
    checkJobUses(job, location, context, errors, sharedPins);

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
    checkSteps(job["steps"], location, context, errors, sharedPins);
  }
}

/**
 * @param {readonly SharedPin[]} sharedPins
 * @param {string[]} errors
 */
function checkSharedAlignment(sharedPins, errors) {
  const first = sharedPins[0];
  for (const pin of sharedPins) {
    if (first !== undefined && pin.sha !== first.sha) {
      errors.push(
        `${pin.location}: ${sharedOwner} pin must match ${first.location} (${first.sha}).`,
      );
    }
  }
}

function main() {
  /** @type {string[]} */
  const errors = [];
  /** @type {SharedPin[]} */
  const sharedPins = [];
  for (const name of readdirSync(workflowDir).sort()) {
    if (/\.ya?ml$/u.test(name)) {
      const file = `${workflowDir}/${name}`;
      const source = readFileSync(file, "utf8");
      try {
        checkWorkflow(parse(source), file, errors, sharedPins);
      } catch (error) {
        errors.push(`${file}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }
  checkSharedAlignment(sharedPins, errors);
  const scripts = readdirSync("scripts", { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".sh"))
    .map((entry) => join(entry.parentPath, entry.name))
    .sort();
  for (const file of scripts) {
    checkShellImages(readFileSync(file, "utf8"), file, errors);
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
