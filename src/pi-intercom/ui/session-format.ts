import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";
import { COMPACT_PREVIEW_LINES } from "../../shared/compact-card-preview.ts";
import { sessionBusyState, type SessionInfo } from "../types.ts";
import type { IntercomSessionScope } from "../runtime-types.ts";
import type { DeviceListing } from "../device-list.ts";
import type { IntercomTransport } from "../transport.ts";
import type { RosterRecovery } from "../roster.ts";
import { normalizeLine } from "../message-format.ts";
import { shellQuote } from "../shell-quote.ts";
import {
  filterProjectSessions,
  sessionNameConflicts,
  sessionTargetFormatter,
} from "../session-targets.ts";

const PACKAGE_ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const SOURCE_CHECKOUT = import.meta.url.endsWith(".ts");
const STALE_IDLE_MS = 10 * 60_000;

/** Render availability without rewriting the status stored by the broker. */
export function withReaderStatus(peer: SessionInfo): SessionInfo {
  return peer.lastReader === false
    ? { ...peer, status: [peer.status, "no last reader"].filter(Boolean).join(", ") }
    : peer;
}

export function formatBrokerStatus(active: IntercomTransport): string {
  const revision = active.brokerCommit === undefined ? "" : ` @ ${active.brokerCommit.slice(0, 8)}`;
  return `Broker: ${active.brokerVersion ?? "unknown"}${revision}\nBroker root: ${normalizeLine(active.brokerRoot) ?? "unknown"}`;
}

function localForkStartCommand(): string {
  return `pi --name worker --extension ${shellQuote(path.join(PACKAGE_ROOT, "src", "index.ts"))}`;
}

function shortenHome(cwd: string): string {
  const home = homedir();
  if (home === "" || home === path.sep) {
    return cwd;
  }
  if (cwd === home) {
    return "~";
  }
  const prefix = home.endsWith(path.sep) ? home : `${home}${path.sep}`;
  return cwd.startsWith(prefix) ? `~/${cwd.slice(prefix.length)}` : cwd;
}

function displayCwd(cwd: string, device?: string): string {
  return device === undefined ? shortenHome(cwd) : cwd;
}

/** Keep checkout context short unless equal path tails would hide the difference. */
export function checkoutLabels(sessions: readonly SessionInfo[]): ReadonlyMap<string, string> {
  const groups = new Map<string, Map<string, readonly string[]>>();
  for (const { cwd } of sessions) {
    const parts = stripVTControlCharacters(cwd).split(/[/\\]/u).filter(Boolean);
    const tail = parts.length === 0 ? stripVTControlCharacters(cwd) : parts.slice(-2).join("/");
    const group = groups.get(tail) ?? new Map<string, readonly string[]>();
    group.set(cwd, parts);
    groups.set(tail, group);
  }
  const labels = new Map<string, string>();
  for (const [tail, group] of groups) {
    const first = group.values().next().value;
    let shared = 0;
    if (group.size > 1 && first !== undefined) {
      const paths = [...group.values()];
      while (shared < first.length - 2 && paths.every((parts) => parts[shared] === first[shared])) {
        shared += 1;
      }
    }
    for (const [cwd, parts] of group) {
      labels.set(cwd, normalizeLine(group.size === 1 ? tail : parts.slice(shared).join("/")) ?? "");
    }
  }
  return labels;
}

/** A bounded terminal preview alongside the unchanged model-facing roster. */
export interface PeerListPreview {
  count: number;
  readonly rows: string[];
}

function appendPeerPreview(
  preview: PeerListPreview | undefined,
  peers: readonly SessionInfo[],
  options: Pick<RowOptions, "target" | "device">,
): void {
  if (preview === undefined) {
    return;
  }
  preview.count += peers.length;
  const available = COMPACT_PREVIEW_LINES - 1 - preview.rows.length;
  if (available === 0 || peers.length === 0) {
    return;
  }
  const checkouts = checkoutLabels(peers);
  for (const peer of peers.slice(0, available)) {
    const at = options.device === undefined ? "" : `@${options.device}`;
    const target = `${options.target(peer)}${at}`;
    const name = normalizeLine(peer.name);
    preview.rows.push(
      [target, checkouts.get(peer.cwd), name === target ? undefined : name, peer.status]
        .filter(Boolean)
        .join(" · "),
    );
  }
}

function trimmedName(session: SessionInfo): string {
  return session.name?.trim() ?? "";
}

export function formatDuration(seconds: number): string {
  if (seconds < 60) {
    return `${seconds}s`;
  }
  return seconds < 3600 ? `${Math.floor(seconds / 60)}m` : `${Math.floor(seconds / 3600)}h`;
}

function age(timestamp: number, now: number): string {
  return `${formatDuration(Math.max(0, Math.floor((now - timestamp) / 1000)))} ago`;
}

function isParkedStatus(status: string | undefined): boolean {
  return status !== undefined && status.toLowerCase().includes("parked");
}

function isStaleLastSeen(session: SessionInfo, now: number): boolean {
  return (
    typeof session.lastSeen === "number" &&
    (now - session.lastSeen > STALE_IDLE_MS || isParkedStatus(session.status))
  );
}

function isStaleIdleChild(session: SessionInfo, now: number): boolean {
  return (
    sessionBusyState(session) === "idle" &&
    typeof session.lastSeen === "number" &&
    now - session.lastSeen > STALE_IDLE_MS
  );
}

function healthTags(session: SessionInfo, now: number): readonly string[] {
  const tags: string[] = [];
  if (typeof session.lastIntercomActivity === "number" && session.lastIntercomActivity > 0) {
    tags.push(`last_intercom_activity:${age(session.lastIntercomActivity, now)}`);
  }
  if (typeof session.lastSeen === "number" && isStaleLastSeen(session, now)) {
    tags.push(`last_seen:${age(session.lastSeen, now)}`);
  }
  if (session.lastTurnError !== undefined && session.lastTurnError !== "") {
    tags.push(`last_turn_error:${session.lastTurnError}`);
  }
  return tags;
}

interface RowOptions {
  readonly current?: SessionInfo;
  readonly self: boolean;
  readonly grouped?: boolean;
  readonly conflicts: (session: SessionInfo) => boolean;
  readonly target: ReturnType<typeof sessionTargetFormatter>;
  readonly now: number;
  readonly device?: string;
}

function atCurrentCwd(session: SessionInfo, current: SessionInfo | undefined): boolean {
  return current?.cwd === session.cwd && current.machineKey === session.machineKey;
}

function locationTag(session: SessionInfo, options: RowOptions): string | undefined {
  if (options.self) {
    return "self";
  }
  if (options.grouped === true) {
    return undefined;
  }
  return atCurrentCwd(session, options.current) ? "same cwd" : undefined;
}

function gitLabel(session: SessionInfo): string | undefined {
  const repo =
    session.gitRepo !== undefined && session.gitRepo !== "" ? session.gitRepo : undefined;
  const branch =
    session.gitBranch !== undefined && session.gitBranch !== "" ? session.gitBranch : undefined;
  if (repo !== undefined && branch !== undefined) {
    return `${repo} (${branch})`;
  }
  if (repo !== undefined) {
    return repo;
  }
  return branch !== undefined ? `branch:${branch}` : undefined;
}

function workingOnTag(session: SessionInfo, now: number): string | undefined {
  if (session.workingOn === undefined || session.workingOn === "") {
    return undefined;
  }
  const claimAge =
    typeof session.workingOnUpdatedAt === "number" && session.workingOnUpdatedAt > 0
      ? ` (${formatDuration(Math.max(0, Math.floor((now - session.workingOnUpdatedAt) / 1000)))})`
      : "";
  return `working_on:${session.workingOn}${claimAge}`;
}

function row(session: SessionInfo, options: RowOptions): string {
  const at = options.device === undefined ? "" : `@${options.device}`;
  const name = trimmedName(session);
  const label = name === "" ? "Unnamed session" : name;
  const target = `${options.target(session)}${at}`;
  const tags = [
    locationTag(session, options),
    session.status,
    options.conflicts(session) ? `target:${target}` : undefined,
    workingOnTag(session, options.now),
    ...healthTags(session, options.now),
  ].filter((tag): tag is string => tag !== undefined && tag !== "");
  const suffix = tags.length > 0 ? ` [${tags.join(", ")}]` : "";
  if (options.grouped === true) {
    return `• ${label}${at} (${target}) (${session.model})${suffix}`;
  }
  const cwdText = displayCwd(session.cwd, options.device);
  const git = gitLabel(session);
  const gitText = git === undefined ? "" : ` · git: ${git}`;
  return `• ${label}${at} (${target}) — ${cwdText} (${session.model})${gitText}${suffix}`;
}

function groupKey(session: SessionInfo): string {
  return `${session.machineKey ?? ""}\0${session.cwd}\0${session.gitRepo ?? ""}\0${session.gitBranch ?? ""}`;
}

function groupHeader(session: SessionInfo, options: Omit<RowOptions, "self" | "grouped">): string {
  const cwdText = displayCwd(session.cwd, options.device);
  const git = gitLabel(session);
  const same =
    options.device === undefined && atCurrentCwd(session, options.current) ? " [same cwd]" : "";
  return git === undefined ? `▸ ${cwdText}${same}` : `▸ git: ${git} · ${cwdText}${same}`;
}

function renderGroupedPeers(
  peers: readonly SessionInfo[],
  options: Omit<RowOptions, "self" | "grouped">,
): readonly string[] {
  const groups: SessionInfo[][] = [];
  let currentKey: string | undefined;
  let currentGroup: SessionInfo[] | undefined;
  for (const peer of peers) {
    const key = groupKey(peer);
    if (currentGroup !== undefined && key === currentKey) {
      currentGroup.push(peer);
    } else {
      currentKey = key;
      currentGroup = [peer];
      groups.push(currentGroup);
    }
  }
  const lines: string[] = [];
  for (const group of groups) {
    const first = group[0];
    if (!first) {
      continue;
    }
    if (group.length === 1) {
      lines.push(row(first, { ...options, self: false, grouped: false }));
      continue;
    }
    lines.push(groupHeader(first, options));
    for (const peer of group) {
      lines.push(row(peer, { ...options, self: false, grouped: true }));
    }
  }
  return lines;
}

export function sessionsForScope(
  sessions: readonly SessionInfo[],
  currentSessionId: string,
  scope: IntercomSessionScope,
): readonly SessionInfo[] {
  return scope === "all" ? sessions : filterProjectSessions(sessions, currentSessionId);
}

function noPeers(hidden: number): string {
  if (hidden > 0) {
    return "No other sessions connected in this project.";
  }
  const start = `No other sessions connected. Start another intercom-enabled session with \`pi --name worker\`, then run \`intercom({ action: "list" })\` again.`;
  return SOURCE_CHECKOUT
    ? `${start} If you are dogfooding this local fork without installing it, start the peer with \`${localForkStartCommand()}\`.`
    : start;
}

type PeerState = ReturnType<typeof sessionBusyState>;
const PEER_STATES: readonly PeerState[] = ["idle", "busy", "unknown"];

function stateCounts(sessions: readonly SessionInfo[]): string {
  return PEER_STATES.map((state) => ({
    state,
    count: sessions.filter((session) => sessionBusyState(session) === state).length,
  }))
    .filter(({ count }) => count > 0)
    .map(({ state, count }) => `${count} ${state}`)
    .join(", ");
}

function projectKey(session: SessionInfo): string {
  const key =
    session.projectId === undefined || session.projectId === "" ? session.cwd : session.projectId;
  return `${session.machineKey ?? ""}\0${key}`;
}

function compareText(left: string, right: string): number {
  if (left === right) {
    return 0;
  }
  return left < right ? -1 : 1;
}

function byProjectGroupThenName(sessions: readonly SessionInfo[]): readonly SessionInfo[] {
  const firstCwd = new Map<string, string>();
  for (const session of sessions) {
    const known = firstCwd.get(projectKey(session));
    if (known === undefined || session.cwd < known) {
      firstCwd.set(projectKey(session), session.cwd);
    }
  }
  return sessions
    .map((session) => ({
      session,
      key: [
        firstCwd.get(projectKey(session)) ?? session.cwd,
        projectKey(session),
        session.cwd,
        session.gitRepo ?? "",
        session.gitBranch ?? "",
        trimmedName(session).toLowerCase(),
        session.id,
      ].join("\0"),
    }))
    .toSorted((left, right) => compareText(left.key, right.key))
    .map(({ session }) => session);
}

function isChild(session: SessionInfo): boolean {
  return session.parentSessionId !== undefined;
}

function matching(sessions: readonly SessionInfo[], query: string): readonly SessionInfo[] {
  const wanted = query.toLowerCase();
  return sessions.filter((session) =>
    [session.name ?? "", session.id].some((value) => value.toLowerCase().includes(wanted)),
  );
}

export interface SessionListView {
  readonly scope?: IntercomSessionScope | undefined;
  readonly query?: string | undefined;
  readonly children?: boolean | undefined;
}

interface BlockView {
  readonly callerIsChild: boolean;
  readonly scope: IntercomSessionScope;
  readonly query: string;
  readonly childRows: boolean;
  readonly partial: boolean;
  readonly now: number;
  readonly render: (peers: readonly SessionInfo[]) => readonly string[];
}

function mainBlock(mains: readonly SessionInfo[], view: BlockView): readonly string[] {
  const label = view.callerIsChild ? "Main sessions" : "Other main sessions";
  const peers = matching(byProjectGroupThenName(mains), view.query);
  const heading =
    view.query === ""
      ? `**${label} (${mains.length}):**`
      : `**${label} matching ${JSON.stringify(view.query)} (${peers.length} of ${mains.length}; omit \`to\` to list all):**`;
  return [heading, ...view.render(peers)];
}

function renderExpandedChildren(
  heading: string,
  children: readonly SessionInfo[],
  view: BlockView,
): readonly string[] {
  const active: SessionInfo[] = [];
  let foldedCount = 0;
  for (const child of children) {
    if (isStaleIdleChild(child, view.now)) {
      foldedCount += 1;
    } else {
      active.push(child);
    }
  }
  const foldedLine =
    foldedCount > 0
      ? [
          `… ${foldedCount} idle child${foldedCount === 1 ? "" : "ren"} unseen >10m folded (${view.partial ? "use exact IDs" : "still addressable by ID/name"}; pass \`to\` to show)`,
        ]
      : [];
  return [heading, ...view.render(byProjectGroupThenName(active)), ...foldedLine];
}

function childBlock(children: readonly SessionInfo[], view: BlockView): readonly string[] {
  const label = `${view.callerIsChild ? "Other child" : "Child"} sessions in your group`;
  if (children.length === 0) {
    return view.childRows ? [`**${label} (0):**`] : [];
  }
  if (view.query !== "") {
    const peers = matching(byProjectGroupThenName(children), view.query);
    const heading = `**${label} matching ${JSON.stringify(view.query)} (${peers.length} of ${children.length}):**`;
    return [heading, ...view.render(peers)];
  }
  const heading = `**${label} (${children.length}: ${stateCounts(children)}):**`;
  if (view.childRows) {
    return renderExpandedChildren(heading, children, view);
  }
  const call = `intercom({ action: "list", ${view.scope === "project" ? 'scope: "project", ' : ""}children: true })`;
  if (view.callerIsChild) {
    const active = children.filter((peer) => sessionBusyState(peer) === "busy");
    return [
      `${heading} active siblings only. List all with \`${call}\` or filter with \`to\`.`,
      ...view.render(byProjectGroupThenName(active)),
    ];
  }
  return [
    `${heading} rows not printed.${view.partial ? "" : " Each is a valid target by name or ID."} Print them with \`${call}\`, or only the matching ones with \`to\`.`,
  ];
}

function hiddenHint(hidden: number): readonly string[] {
  return hidden > 0
    ? [
        `${hidden} session${hidden === 1 ? "" : "s"} in other projects hidden. Use \`intercom({ action: "list", scope: "all" })\` to show every reachable session.`,
      ]
    : [];
}

export function formatSessionListSections(
  allSessions: readonly SessionInfo[],
  id: string,
  view: SessionListView = {},
  recovery?: RosterRecovery,
  preview?: PeerListPreview,
): string {
  const current = allSessions.find((session) => session.id === id);
  if (!current) {
    throw new Error("Current session is missing from intercom session list.");
  }
  const scope = view.scope ?? "all";
  const scoped = sessionsForScope(allSessions, id, scope);
  const hidden = allSessions.length - scoped.length;
  const others = scoped.filter((session) => session.id !== id);
  const now = Date.now();
  const options: Omit<RowOptions, "self" | "grouped"> = {
    current,
    conflicts: sessionNameConflicts(allSessions),
    target: recovery === undefined ? sessionTargetFormatter(allSessions) : (session) => session.id,
    now,
  };
  const previewBlocks: (readonly SessionInfo[])[] | undefined =
    preview === undefined ? undefined : [];
  const blockView: BlockView = {
    callerIsChild: isChild(current),
    scope,
    query: (view.query ?? "").trim(),
    childRows: view.children === true,
    partial: recovery !== undefined,
    now,
    render: (peers) => {
      previewBlocks?.push(peers);
      return renderGroupedPeers(peers, options);
    },
  };
  const mains = mainBlock(
    others.filter((session) => !isChild(session)),
    blockView,
  );
  const children = childBlock(others.filter(isChild), blockView);
  if (previewBlocks !== undefined) {
    appendPeerPreview(preview, previewBlocks.flat(), options);
  }
  return [
    recovery === undefined
      ? []
      : [`${formatRosterRecovery(recovery)} Use full session IDs with \`exact: true\`.`],
    ["**Current session:**", row(current, { ...options, self: true })],
    [...mains, ...(others.length === 0 && recovery === undefined ? [noPeers(hidden)] : [])],
    children,
    hiddenHint(hidden),
  ]
    .filter((lines) => lines.length > 0)
    .map((lines) => lines.join("\n"))
    .join("\n\n");
}

function withoutDevice(query: string, device: string): string {
  const suffix = `@${device}`.toLowerCase();
  return query.toLowerCase().endsWith(suffix) ? query.slice(0, -suffix.length) : query;
}

export interface DeviceListView extends Pick<SessionListView, "scope" | "query"> {
  readonly firstMatch?: boolean | undefined;
  readonly repoKey?: string | undefined;
}

export function rosterRecoveryForView(
  recovery: RosterRecovery | undefined,
  view?: SessionListView,
): RosterRecovery | undefined {
  return recovery !== undefined &&
    (view?.scope === "project" || (view?.query ?? "").trim() !== "" || view?.children === true)
    ? { until: recovery.until }
    : recovery;
}

export function formatRosterRecovery({ reconnecting }: RosterRecovery): string {
  return reconnecting === undefined
    ? "Roster incomplete while Intercom reconnects."
    : `Roster incomplete: ${reconnecting} ${reconnecting === 1 ? "peer is" : "peers are"} reconnecting.`;
}

export function deviceSessionsForScope(
  sessions: readonly SessionInfo[],
  view?: DeviceListView,
): readonly SessionInfo[] {
  if (view?.scope !== "project") {
    return sessions;
  }
  const key = view.repoKey;
  return key === undefined || key === ""
    ? []
    : sessions.filter((session) => session.repoKey === key);
}

export function deviceRoster(
  listing: Extract<DeviceListing, { sessions: readonly SessionInfo[] }>,
  view?: DeviceListView,
  query = view?.query ?? "",
): { readonly scoped: readonly SessionInfo[]; readonly peers: readonly SessionInfo[] } {
  const scoped = deviceSessionsForScope(listing.sessions, view);
  return { scoped, peers: matching(scoped, withoutDevice(query.trim(), listing.device)) };
}

function deviceBlock(
  listing: DeviceListing,
  query: string,
  view?: DeviceListView,
  preview?: PeerListPreview,
): string {
  if ("failure" in listing) {
    return `**${listing.device}:** ${listing.failure}`;
  }
  const { device, sessions, now, idle } = listing;
  const recovery = rosterRecoveryForView(listing.recovery, { ...view, query });
  if (idle === true) {
    return `**Main sessions on ${device} (0):** no Pi session is connected there.`;
  }
  if (sessions.length === 0 && recovery === undefined) {
    return `**Main sessions on ${device} (0):** no sessions listed.`;
  }
  const { scoped, peers } = deviceRoster(listing, view, query);
  if (scoped.length === 0 && recovery === undefined) {
    const reason =
      view?.repoKey === undefined || view.repoKey === ""
        ? "the current session has no Git origin identity."
        : "none match the current Git repository.";
    return `**Main sessions on ${device} (0 of ${sessions.length}):** ${reason}`;
  }
  const options: Omit<RowOptions, "self" | "grouped"> = {
    conflicts: sessionNameConflicts(sessions),
    target:
      view?.firstMatch === true || recovery !== undefined
        ? (session) => session.id
        : sessionTargetFormatter(sessions),
    now,
    device,
  };
  const count =
    query === ""
      ? `(${scoped.length})`
      : `matching ${JSON.stringify(query)} (${peers.length} of ${scoped.length})`;
  const sorted = byProjectGroupThenName(peers);
  appendPeerPreview(preview, sorted, options);
  return [
    `**Main sessions on ${device} ${count}:**`,
    ...(recovery === undefined
      ? []
      : [`${formatRosterRecovery(recovery)} Use full IDs@device with \`exact: true\`.`]),
    ...renderGroupedPeers(sorted, options),
  ].join("\n");
}

export function formatDeviceListings(
  listings: readonly DeviceListing[],
  query = "",
  view?: DeviceListView,
  preview?: PeerListPreview,
): string {
  return [
    ...listings.map((listing) => deviceBlock(listing, query.trim(), view, preview)),
    "**Other devices:** send and last use the targets above, which end in @device.",
  ].join("\n\n");
}
