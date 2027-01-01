import { formatNumber } from "@earendil-works/pi-roam/v1";
import { subagentsPlugin } from "./plugin.ts";

const steered = { en: "Steered", de: "Anweisungen gesendet" };
const states = new Map([
  ["pending", { en: "Pending", de: "Ausstehend" }],
  ["running", { en: "Running", de: "Läuft" }],
  ["answered", { en: "Answered", de: "Beantwortet" }],
  ["unanswered", { en: "No answer", de: "Keine Antwort" }],
  ["stopping", { en: "Stop requested", de: "Stopp angefordert" }],
  ["aborted", { en: "Stopped", de: "Gestoppt" }],
  ["failed", { en: "Failed", de: "Fehlgeschlagen" }],
  ["steered", steered],
  ["queued", { en: "Instructions queued", de: "Anweisungen in der Warteschlange" }],
  ["messageQueued", { en: "Message queued", de: "Nachricht in der Warteschlange" }],
  ["read", { en: "Reply read", de: "Antwort gelesen" }],
  ["skipped", { en: "Skipped", de: "Übersprungen" }],
  ["sent", { en: "Message sent", de: "Nachricht gesendet" }],
  ["uncertain", { en: "Delivery uncertain", de: "Zustellung ungewiss" }],
  ["partial", { en: "Partial success", de: "Teilweise erfolgreich" }],
  ["interrupted", { en: "Interrupted", de: "Unterbrochen" }],
  ["connected", { en: "Connected", de: "Verbunden" }],
  ["local", { en: "Local", de: "Lokal" }],
  ["continued", { en: "Continued", de: "Fortgesetzt" }],
  ["handled", { en: "Handled", de: "Abgehakt" }],
  ["updated", { en: "Activity updated", de: "Aktivität aktualisiert" }],
  ["cleared", { en: "Activity cleared", de: "Aktivität gelöscht" }],
]);

function state(status: string, locale: "en" | "de"): string {
  return states.get(status)?.[locale] ?? "";
}

function withState(name: string, status: string, locale: "en" | "de"): string {
  return [name, state(status, locale)].filter(Boolean).join(" · ");
}

function count(n: number, noun: string) {
  return `${n === 0 ? "No" : formatNumber(n)} ${noun}${n === 1 ? "" : "s"}`;
}

function germanCount(n: number, singular: string, plural: string) {
  return `${formatNumber(n)} ${n === 1 ? singular : plural}`;
}

export const messages = subagentsPlugin.messages({
  en: {
    settingsTitle: "Pi Subagents",
    settingsNote:
      "Keep Roam’s built-in Subagents plugin on for the side pane and Open buttons. Turn off its “Start and message subagents” switch to use only Pi Subagents tools.",
    settingsHidden:
      "Agents here and below do not get Pi Subagents tools. Runs already in progress still finish and report back.",
    switchDelegate: "Delegate work",
    switchDelegateLine: "Start background subagents from the main conversation.",
    switchRuns: "Manage runs",
    switchRunsLine: "Inspect, continue, or stop runs.",
    switchIntercom: "Message agents with Intercom",
    switchIntercomLine: "List agents, send them messages, and read their replies.",
    subagent: "Subagent",
    delegated: "Delegated",
    forked: "Forked",
    readOnly: "Read-only",
    pending: "Pending",
    done: "Done",
    failedBadge: "Failed",
    runDetails: "Run details",
    changedFiles: "Changed files",
    model: "Model",
    cwd: "Working folder",
    running: "Running…",
    interrupted: state("interrupted", "en"),
    callFailed: "The call failed.",
    uncertain: state("uncertain", "en"),
    uncertainGuidance:
      "The message may have been sent. Do not retry automatically. Check with the recipient or verify delivery first.",
    resolvedRecipient: (recipient: string) => `Recipient: ${recipient}`,
    replyReadProgress: (completed: number, total: number) =>
      `${formatNumber(completed)} of ${formatNumber(total)} reads finished`,
    batchLastSkipped: (total: number, skipped: number) =>
      `${formatNumber(total - skipped)} of ${formatNumber(total)} checked · ${formatNumber(skipped)} skipped`,
    replyFrom: (name: string) => `Reply from ${name}`,
    truncation: (offset: number, total: number) =>
      `More available at offset ${formatNumber(offset)} of ${formatNumber(total)}.`,
    truncationAt: (offset: number) => `More available at offset ${formatNumber(offset)}.`,
    stopped: "Stopped",
    cancelled: "Cancelled",
    cancelledMessage: (name: string) => `Stopped messaging ${name !== "" ? name : "a peer"}`,
    cancelledDelegation: (name: string) =>
      name === "" ? "Cancelled delegation" : `Cancelled delegation to ${name}`,
    failed: "Ended without an answer",
    open: (name: string) => `Open ${name}’s transcript`,
    delegation: (forked: boolean, readOnly: boolean, model: string) =>
      [forked ? "Forked" : "Delegated", readOnly ? "Read-only" : "", model]
        .filter(Boolean)
        .join(" · "),
    result: (name: string, status: string) => withState(name, status, "en"),
    runs: (n: number) => count(n, "run"),
    unhandled: (n: number) => count(n, "unhandled run"),
    peers: (n: number) => count(n, "peer"),
    managed: (n: number, place: "first" | "later") =>
      `${place === "first" ? "Used" : "used"} subagent controls${n === 1 ? "" : ` ${formatNumber(n)} times`}`,
    communicated: (n: number, place: "first" | "later") =>
      `${place === "first" ? "Used" : "used"} Intercom${n === 1 ? "" : ` ${formatNumber(n)} times`}`,
    delegate: (name: string, live: boolean) =>
      `${live ? "Delegating" : "Delegated"} to ${name !== "" ? name : "a subagent"}`,
    list: (live: boolean): string => (live ? "Listing runs" : "Listed runs"),
    listUnhandled: (live: boolean): string =>
      live ? "Checking unhandled runs" : "Checked unhandled runs",
    inspect: (name: string, live: boolean) =>
      `${live ? "Inspecting" : "Inspected"} ${name !== "" ? name : "a subagent"}`,
    stop: (name: string, live: boolean) =>
      `${live ? "Asking" : "Asked"} ${name !== "" ? name : "a subagent"} to stop`,
    steer: (name: string, live: boolean) =>
      `${live ? "Steering" : "Steered"} ${name !== "" ? name : "a subagent"}`,
    queue: (name: string, live: boolean) =>
      `${live ? "Queuing" : "Queued"} instructions for ${name !== "" ? name : "a subagent"}`,
    continue: (name: string, live: boolean) =>
      `${live ? "Continuing" : "Continued"} ${name !== "" ? name : "a subagent"}`,
    handled: (name: string, live: boolean) =>
      `${live ? "Marking" : "Marked"} ${name !== "" ? `${name}’s run` : "a run"} as handled`,
    handledRuns: (n: number, live: boolean) =>
      `${live ? "Marking" : "Marked"} ${count(n, "run")} as handled`,
    listPeers: (live: boolean): string => (live ? "Listing peers" : "Listed peers"),
    queuedMessage: (name: string) => `Queued message for ${name !== "" ? name : "a peer"}`,
    failedMessage: (name: string) => `Could not message ${name !== "" ? name : "a peer"}`,
    uncertainMessage: (name: string) =>
      `Could not confirm message to ${name !== "" ? name : "a peer"}`,
    send: (name: string, live: boolean) =>
      `${live ? "Messaging" : "Messaged"} ${name !== "" ? name : "a peer"}`,
    last: (name: string, live: boolean) =>
      `${live ? "Reading" : "Read"} ${name !== "" ? `${name}’s reply` : "a reply"}`,
    failedLast: (name: string) => `Could not read ${name === "" ? "the reply" : `${name}’s reply`}`,
    batchSend: (n: number, name: string, live: boolean, status: string) => {
      if (n === 0) {
        return "No peers to message";
      }
      const target = name === "" ? count(n, "peer") : name;
      return live
        ? `Sending a message to ${target}`
        : withState(`Message results for ${target}`, status, "en");
    },
    batchLast: (n: number, name: string, live: boolean, status: string) => {
      if (n === 0) {
        return "No peers to read replies from";
      }
      const target = name === "" ? count(n, "peer") : name;
      return live
        ? `Reading ${n === 1 ? "a reply" : "replies"} from ${target}`
        : withState(`Reply results for ${target}`, status, "en");
    },
    update: (live: boolean): string => (live ? "Updating activity" : "Updated activity"),
    clear: (live: boolean): string => (live ? "Clearing activity" : "Cleared activity"),
    status: (live: boolean): string => (live ? "Checking connection" : "Checked connection"),
    manage: (live: boolean): string => (live ? "Managing subagents" : "Managed subagents"),
    communicate: (live: boolean): string => (live ? "Using Intercom" : "Used Intercom"),
  },
  de: {
    settingsTitle: "Pi Subagents",
    settingsNote:
      "Lass das integrierte Plugin „Subagenten“ für den seitlichen Bereich und die Schaltflächen „Öffnen“ aktiv. Schalte dort „Subagenten starten und ihnen schreiben“ aus, um nur die Werkzeuge von Pi Subagents zu nutzen.",
    settingsHidden:
      "Agenten hier und in untergeordneten Bereichen erhalten keine Werkzeuge von Pi Subagents. Bereits laufende Aufträge werden abgeschlossen und melden ihre Ergebnisse zurück.",
    switchDelegate: "Aufgaben delegieren",
    switchDelegateLine: "Subagenten aus der Hauptunterhaltung im Hintergrund starten.",
    switchRuns: "Aufträge verwalten",
    switchRunsLine: "Aufträge prüfen, fortsetzen oder stoppen.",
    switchIntercom: "Agenten über Intercom kontaktieren",
    switchIntercomLine: "Agenten auflisten, ihnen Nachrichten senden und ihre Antworten lesen.",
    subagent: "Subagent",
    delegated: "Delegiert",
    forked: "Abgezweigt",
    readOnly: "Schreibgeschützt",
    pending: "Ausstehend",
    done: "Fertig",
    failedBadge: "Fehlgeschlagen",
    runDetails: "Auftragsdetails",
    changedFiles: "Geänderte Dateien",
    model: "Modell",
    cwd: "Arbeitsordner",
    running: "Läuft …",
    interrupted: state("interrupted", "de"),
    callFailed: "Der Aufruf ist fehlgeschlagen.",
    uncertain: state("uncertain", "de"),
    uncertainGuidance:
      "Die Nachricht wurde möglicherweise gesendet. Nicht automatisch erneut senden. Prüfe zuerst die Zustellung oder frage beim Empfänger nach.",
    resolvedRecipient: (recipient) => `Empfänger: ${recipient}`,
    replyReadProgress: (completed, total) =>
      `${formatNumber(completed)} von ${formatNumber(total)} Antwortabfragen abgeschlossen`,
    batchLastSkipped: (total, skipped) =>
      `${formatNumber(total - skipped)} von ${formatNumber(total)} geprüft · ${formatNumber(skipped)} übersprungen`,
    replyFrom: (name) => `Antwort von ${name}`,
    truncation: (offset, total) =>
      `Weitere Inhalte ab Position ${formatNumber(offset)} von ${formatNumber(total)}.`,
    truncationAt: (offset) => `Weitere Inhalte ab Position ${formatNumber(offset)}.`,
    stopped: "Gestoppt",
    cancelled: "Abgebrochen",
    cancelledMessage: (name) =>
      `Nachricht an ${name === "" ? "einen anderen Agenten" : name} abgebrochen`,
    cancelledDelegation: (name) =>
      name === "" ? "Delegation abgebrochen" : `Delegation an ${name} abgebrochen`,
    failed: "Ohne Antwort beendet",
    open: (name) => `Unterhaltung von ${name} öffnen`,
    delegation: (forked, readOnly, model) =>
      [forked ? "Abgezweigt" : "Delegiert", readOnly ? "Schreibgeschützt" : "", model]
        .filter(Boolean)
        .join(" · "),
    result: (name, status) => withState(name, status, "de"),
    runs: (n) => germanCount(n, "Auftrag", "Aufträge"),
    unhandled: (n) => germanCount(n, "offener Auftrag", "offene Aufträge"),
    peers: (n) => germanCount(n, "anderer Agent", "andere Agenten"),
    managed: (n) =>
      n === 1
        ? "Subagenten-Steuerung genutzt"
        : `Subagenten-Steuerung ${formatNumber(n)}-mal genutzt`,
    communicated: (n) => (n === 1 ? "Intercom genutzt" : `Intercom ${formatNumber(n)}-mal genutzt`),
    delegate: (name, live) =>
      `Auftrag an ${name === "" ? "einen Subagenten" : name} ${live ? "wird delegiert" : "delegiert"}`,
    list: (live) => (live ? "Aufträge werden aufgelistet" : "Aufträge aufgelistet"),
    listUnhandled: (live) => (live ? "Offene Aufträge werden geprüft" : "Offene Aufträge geprüft"),
    inspect: (name, live) =>
      `${name === "" ? "Subagent" : name}: Auftrag ${live ? "wird geprüft" : "geprüft"}`,
    stop: (name, live) =>
      `${name === "" ? "Subagent" : name}: Stopp ${live ? "wird angefordert" : "angefordert"}`,
    steer: (name, live) =>
      `Anweisungen an ${name === "" ? "einen Subagenten" : name} ${live ? "werden gesendet" : "gesendet"}`,
    queue: (name, live) =>
      `Anweisungen für ${name === "" ? "einen Subagenten" : name} ${live ? "werden eingereiht" : "eingereiht"}`,
    continue: (name, live) =>
      `Auftrag von ${name === "" ? "einem Subagenten" : name} ${live ? "wird fortgesetzt" : "fortgesetzt"}`,
    handled: (name, live) =>
      `${name === "" ? "Auftrag" : `Auftrag von ${name}`} ${live ? "wird abgehakt" : "abgehakt"}`,
    handledRuns: (n, live) => {
      const runs = germanCount(n, "Auftrag", "Aufträge");
      return live ? `${runs} ${n === 1 ? "wird" : "werden"} abgehakt` : `${runs} abgehakt`;
    },
    listPeers: (live) => (live ? "Agenten werden aufgelistet" : "Agenten aufgelistet"),
    queuedMessage: (name) =>
      `Nachricht an ${name === "" ? "einen anderen Agenten" : name} eingereiht`,
    failedMessage: (name) =>
      `Nachricht an ${name === "" ? "einen anderen Agenten" : name} fehlgeschlagen`,
    uncertainMessage: (name) =>
      `Zustellung an ${name === "" ? "einen anderen Agenten" : name} ungewiss`,
    send: (name, live) =>
      `Nachricht an ${name === "" ? "einen anderen Agenten" : name} ${live ? "wird gesendet" : "gesendet"}`,
    last: (name, live) =>
      `${name === "" ? "Antwort" : `Antwort von ${name}`} ${live ? "wird gelesen" : "gelesen"}`,
    failedLast: (name) =>
      `${name === "" ? "Antwort" : `Antwort von ${name}`} konnte nicht gelesen werden`,
    batchSend: (n, name, live, status) => {
      if (n === 0) {
        return "Keine Empfänger für die Nachricht";
      }
      const target = name === "" ? `${formatNumber(n)} Agenten` : name;
      return live
        ? `Nachricht an ${target} wird gesendet`
        : withState(`Zustellstatus für ${target}`, status, "de");
    },
    batchLast: (n, name, live, status) => {
      if (n === 0) {
        return "Keine Agenten für die Antwortabfrage";
      }
      const target = name === "" ? `${formatNumber(n)} Agenten` : name;
      if (live) {
        return n === 1
          ? `Antwort von ${target} wird gelesen`
          : `Antworten von ${target} werden gelesen`;
      }
      return withState(`Antwortstatus für ${target}`, status, "de");
    },
    update: (live) => (live ? "Aktivität wird aktualisiert" : "Aktivität aktualisiert"),
    clear: (live) => (live ? "Aktivität wird gelöscht" : "Aktivität gelöscht"),
    status: (live) => (live ? "Verbindung wird geprüft" : "Verbindung geprüft"),
    manage: (live) => (live ? "Subagenten werden verwaltet" : "Subagenten verwaltet"),
    communicate: (live) => (live ? "Intercom wird genutzt" : "Intercom genutzt"),
  },
});
