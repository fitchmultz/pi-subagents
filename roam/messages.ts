import { formatNumber } from "@earendil-works/pi-roam/v1";
import { subagentsPlugin } from "./plugin.ts";

function state(status: string): string {
  switch (status) {
    case "review":
      return "Awaiting review";
    case "pending":
      return "Pending";
    case "running":
      return "Running";
    case "answered":
      return "Answered";
    case "unanswered":
      return "No answer";
    case "stopping":
      return "Stop requested";
    case "aborted":
      return "Stopped";
    case "failed":
      return "Failed";
    case "approved":
      return "Checkpoint approved";
    case "corrected":
    case "steered":
      return "Steered";
    case "queued":
      return "Instructions queued";
    case "messageQueued":
      return "Message queued";
    case "read":
      return "Reply read";
    case "sent":
      return "Message sent";
    case "uncertain":
      return "Delivery uncertain";
    case "connected":
      return "Connected";
    case "local":
      return "Local";
    case "continued":
      return "Continued";
    case "updated":
      return "Activity updated";
    case "cleared":
      return "Activity cleared";
    default:
      return "";
  }
}

function count(n: number, noun: string) {
  return `${n === 0 ? "No" : formatNumber(n)} ${noun}${n === 1 ? "" : "s"}`;
}

export const messages = subagentsPlugin.messages({
  en: {
    subagent: "Subagent",
    delegated: "Delegated",
    forked: "Forked",
    readOnly: "Read-only",
    paused: "Paused for review",
    running: "Running…",
    interrupted: "Interrupted",
    callFailed: "The call failed.",
    uncertain: state("uncertain"),
    truncation: (offset: number, total: number) =>
      `More available at offset ${formatNumber(offset)} of ${formatNumber(total)}.`,
    showMore: "Show more",
    showLess: "Show less",
    stopped: "Stopped",
    cancelled: "Cancelled",
    cancelledMessage: (name: string) => `Stopped messaging ${name !== "" ? name : "a peer"}`,
    cancelledDelegation: (name: string) =>
      name === "" ? "Cancelled delegation" : `Cancelled delegation to ${name}`,
    failed: "Ended without an answer",
    answered: "Answered",
    open: (name: string) => `Open ${name}’s transcript`,
    delegation: (forked: boolean, readOnly: boolean, model: string) =>
      [forked ? "Forked" : "Delegated", readOnly ? "Read-only" : "", model]
        .filter(Boolean)
        .join(" · "),
    result: (name: string, status: string) => [name, state(status)].filter(Boolean).join(" · "),
    runs: (n: number) => count(n, "run"),
    unhandled: (n: number) => count(n, "unhandled run"),
    peers: (n: number) => count(n, "peer"),
    managed: (n: number, place: "first" | "later") =>
      `${place === "first" ? "Used" : "used"} subagent tools ${n === 1 ? "once" : `${formatNumber(n)} times`}`,
    communicated: (n: number, place: "first" | "later") =>
      `${place === "first" ? "Used" : "used"} Intercom ${formatNumber(n)} ${n === 1 ? "time" : "times"}`,
    delegate: (name: string, live: boolean) =>
      `${live ? "Delegating" : "Delegated"} to ${name !== "" ? name : "a subagent"}`,
    list: (live: boolean) => (live ? "Listing runs" : "Listed runs"),
    listUnhandled: (live: boolean) => (live ? "Checking unhandled runs" : "Checked unhandled runs"),
    inspect: (name: string, live: boolean) =>
      `${live ? "Inspecting" : "Inspected"} ${name !== "" ? name : "a subagent"}`,
    stop: (name: string, live: boolean) =>
      `${live ? "Asking" : "Asked"} ${name !== "" ? name : "a subagent"} to stop`,
    approve: (name: string, live: boolean) =>
      `${live ? "Approving" : "Approved"} ${name !== "" ? `${name}’s checkpoint` : "a checkpoint"}`,
    steer: (name: string, live: boolean) =>
      `${live ? "Steering" : "Steered"} ${name !== "" ? name : "a subagent"}`,
    queue: (name: string, live: boolean) =>
      `${live ? "Queuing" : "Queued"} instructions for ${name !== "" ? name : "a subagent"}`,
    continue: (name: string, live: boolean) =>
      `${live ? "Continuing" : "Continued"} ${name !== "" ? name : "a subagent"}`,
    handled: (name: string, live: boolean) =>
      `${live ? "Marking" : "Marked"} ${name !== "" ? `${name}’s run` : "a run"} as handled`,
    listPeers: (live: boolean) => (live ? "Listing peers" : "Listed peers"),
    queuedMessage: (name: string) => `Queued message for ${name !== "" ? name : "a peer"}`,
    failedMessage: (name: string) => `Could not message ${name !== "" ? name : "a peer"}`,
    uncertainMessage: (name: string) =>
      `Could not confirm message to ${name !== "" ? name : "a peer"}`,
    send: (name: string, live: boolean) =>
      `${live ? "Messaging" : "Messaged"} ${name !== "" ? name : "a peer"}`,
    last: (name: string, live: boolean) =>
      `${live ? "Reading" : "Read"} ${name !== "" ? `${name}’s reply` : "a reply"}`,
    update: (live: boolean) => (live ? "Updating activity" : "Updated activity"),
    clear: (live: boolean) => (live ? "Clearing activity" : "Cleared activity"),
    status: (live: boolean) => (live ? "Checking connection" : "Checked connection"),
    manage: (live: boolean) => (live ? "Managing subagents" : "Managed subagents"),
    communicate: (live: boolean) => (live ? "Using Intercom" : "Used Intercom"),
  },
});
