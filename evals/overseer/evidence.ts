import * as fs from "node:fs";
import * as path from "node:path";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import {
  captureOwnerBranchContext,
  MAX_RULE_CHARS,
  type OwnerBranchContext,
} from "../../src/agent/overseer-owner-context.ts";
import {
  prepareParentEvidence,
  type ParentEvidence,
} from "../../src/agent/overseer-parent-evidence.ts";
import { extractParentAction, type ParentAction } from "../../src/agent/overseer-parent-skeptic.ts";
import {
  actionInBatch,
  coordinationAction,
  evidenceExcerpt,
  fitStandingRuleSections,
  PARENT_EVIDENCE_BUDGET,
} from "../../src/agent/overseer-parent-prompt-budget.ts";

import { checkpointGuidance } from "../../src/agent/overseer-guidance.ts";
import type { SkepticEvaluationInput } from "../../src/agent/overseer-skeptic.ts";
import { privateDir, save, type Frozen } from "./cases.ts";
import { launchFor } from "./extract.ts";
import { journal } from "./journal.ts";

type Parent = NonNullable<Frozen["parent"]>;
type Child = NonNullable<Frozen["child"]>;
type Call = { id: string; name: string; input: Record<string, unknown> };
export type Prepared =
  | {
      role: "parent";
      sessionId: string;
      action: ParentAction;
      context: OwnerBranchContext;
      evidence: ParentEvidence;
      standingRules: readonly string[];
    }
  | {
      role: "child";
      runId: string;
      input: Pick<
        SkepticEvaluationInput,
        | "taskPrompt"
        | "diff"
        | "supplementalContext"
        | "changedFiles"
        | "guidance"
        | "review"
        | "ownerContext"
        | "standingRules"
      >;
    };

function siblingCalls(branch: SessionEntry[], id: string) {
  for (const entry of branch.toReversed()) {
    if (entry.type !== "message") {
      continue;
    }
    const message = entry.message;
    if (message.role === "toolResult") {
      const nested = message.nestedCalls?.calls.find((call) => call.id === id);
      if (nested?.arguments) {
        return [{ id, name: nested.name, input: nested.arguments }];
      }
    }
    if (message.role !== "assistant") {
      continue;
    }
    const calls = message.content.filter((block) => block.type === "toolCall");
    if (calls.some((call) => call.id === id)) {
      return calls.map((call) => ({ id: call.id, name: call.name, input: call.arguments }));
    }
  }
  throw new Error("Submitted action not found on cutoff branch");
}

function siblingRows(calls: Call[]) {
  const siblings = new Map<string, string>();
  for (const call of calls) {
    const action = coordinationAction(call.name, call.input);
    if (action) {
      siblings.set(
        call.id,
        `- ${action.label}: ${evidenceExcerpt(action.text, PARENT_EVIDENCE_BUDGET.targetChars)}`,
      );
    }
  }
  return siblings;
}

async function parentAction(branch: SessionEntry[], parent: Parent) {
  const calls = siblingCalls(branch, parent.toolCallId);
  const target = parent.submitted ?? calls.find((call) => call.id === parent.toolCallId);
  if (!target) {
    throw new Error("Missing parent action");
  }
  const proposed = await extractParentAction(target.name, target.input);
  if (!proposed) {
    throw new Error("Not an Overseer-reviewed action");
  }
  const batch = siblingRows([...calls, ...(parent.siblings ?? [])]);
  return actionInBatch({ ...proposed, cwd: parent.cwd }, parent.toolCallId, batch);
}

function restoreWatchers(item: Frozen, parent: Parent, base: string) {
  const paths = new Map<string, string>();
  for (const saved of parent.watchers ?? []) {
    const { sessionId, timestamp } = item.source;
    if (!/^[\da-f-]{36}$/u.test(sessionId) || saved.observedAt > Date.parse(timestamp)) {
      throw new Error("Invalid watcher session or cutoff");
    }
    const dir = privateDir(path.join(base, "background-commands", sessionId, saved.id), true);
    const logFile = path.join(dir, "output.log");
    paths.set(saved.logFile, logFile);
    save(
      dir,
      "job.json",
      JSON.stringify({
        job: {
          id: saved.id,
          command: saved.command,
          cwd: saved.cwd,
          createdAt: saved.createdAt,
          logFile,
        },
      }),
    );
    save(dir, "output.log", saved.verdict);
    fs.utimesSync(logFile, saved.observedAt / 1000, saved.observedAt / 1000);
  }
  return paths;
}

async function parentReview(item: Frozen, parent: Parent, base: string): Promise<Prepared> {
  const session = journal(item.source, base, restoreWatchers(item, parent, base));
  const action = await parentAction(session.getBranch(), parent);
  if ((action.kind === "bash") !== (item.kind === "parent-shell")) {
    throw new Error("Parent action kind mismatch");
  }
  const runs = parent.runs?.map((run) => ({ ...run, name: run.name, endedAt: run.endedAt }));
  return {
    role: "parent",
    sessionId: item.source.sessionId,
    action,
    context: captureOwnerBranchContext(session) ?? {
      ownerConversation: "",
      ownerTexts: [],
      recentAssistantUpdates: [],
    },
    evidence: prepareParentEvidence(session)(action, runs),
    standingRules: item.standingRules ?? [],
  };
}

function childGuidance(item: Frozen, child: Child, base: string) {
  const session = journal(item.source, base);
  const entries = session.getBranch();
  const index = entries.findIndex((entry) => entry.id === child.baselineLeaf);
  if (child.baselineLeaf !== undefined && index < 0) {
    throw new Error("Child baseline is not an ancestor");
  }
  const baseline = new Set(entries.slice(0, index + 1).map((entry) => entry.id));
  const admittedCorrections = new Map(child.corrections?.map((row) => [row.id, row]));
  return checkpointGuidance(session, launchFor(item.source, child, base), {
    baseline,
    admittedCorrections,
  });
}

function owner(item: Frozen, child: Child, base: string) {
  if (!item.ownerSource) {
    return child.ownerContext;
  }
  if (Date.parse(item.ownerSource.timestamp) > Date.parse(item.source.timestamp)) {
    throw new Error("Owner journal is later than child cutoff");
  }
  return captureOwnerBranchContext(journal(item.ownerSource, base))?.ownerConversation;
}

export async function prepare(item: Frozen, base: string): Promise<Prepared> {
  if (item.parent) {
    return parentReview(item, item.parent, base);
  }
  const child = item.child;
  if (!child || child.diff === undefined || !child.changedFiles) {
    throw new Error("Missing child evidence");
  }
  const guidance = childGuidance(item, child, base);
  const priorFindings = child.priorFindings?.map((row) => ({ ...row, tree: row.tree })) ?? [];
  return {
    role: "child",
    runId: item.source.sessionId,
    input: {
      taskPrompt: child.taskPrompt,
      diff: child.diff,
      supplementalContext: child.supplementalContext,
      changedFiles: child.changedFiles,
      guidance,
      ownerContext: owner(item, child, base),
      standingRules: fitStandingRuleSections(item.standingRules ?? [], MAX_RULE_CHARS),
      review: {
        description: child.description ?? "Frozen worktree",
        tree: child.tree,
        history: child.history ?? [],
        priorFindings,
        sharedScope: child.sharedScope,
        focus: child.focus,
        final: item.kind === "child-final",
      },
    },
  };
}
