import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { test as nodeTest } from "node:test";
import {
  filterProjectSessions,
  formatSessionTarget,
  resolveSessionTarget,
  sessionNameConflicts,
} from "../../src/pi-intercom/session-targets.ts";
import type { SessionInfo } from "../../src/pi-intercom/types.ts";
import {
  formatDeviceListings,
  formatSessionListSections,
} from "../../src/pi-intercom/ui/session-format.ts";

const sessions = [
  { id: "abcdefgh-1111-2222-3333-444444444444", name: "worker" },
  { id: "abcdefgi-1111-2222-3333-444444444444", name: "reviewer" },
  { id: "xyz00000-1111-2222-3333-444444444444", name: "abcdefgh" },
] as const;

function makePeer(
  id: string,
  name: string,
  cwd = "/repo",
  extra: Partial<SessionInfo> = {},
): SessionInfo {
  return { id, name, cwd, model: "fixture", ...extra };
}

nodeTest("formatSessionTarget returns the shortest safe prefix across ids and names", () => {
  assert.equal(formatSessionTarget(sessions[0], sessions), "abcdefgh-");
  assert.equal(formatSessionTarget(sessions[1], sessions), "abcdefgi");
});

nodeTest("filtered lists disambiguate both neighboring IDs and names outside the view", () => {
  const rows = [
    makePeer("abcDEF01234-5", "middle"),
    makePeer("abcdef01235-6", "right"),
    makePeer("abcdef0122-4", "left"),
    makePeer("owner-id", "ABCDEF01234"),
  ];
  const listing = formatSessionListSections(rows, "owner-id", { query: "middle" });
  assert.match(listing, /middle \(abcDEF01234-\)/u);
  assert.doesNotMatch(listing, /left|right/u);
});

nodeTest("the roster detects other IDs' names and prefixes but allows self-overlap", () => {
  const extra = {
    duplicate: { id: "duplicate-1111", name: " Worker " },
    selfOverlap: { id: "self-overlap-1111", name: " Self " },
    shortOverlap: { id: "short-1111", name: " abc " },
  };
  const conflicts = sessionNameConflicts([...sessions, ...Object.values(extra)]);
  assert.equal(conflicts(sessions[0]), true);
  assert.equal(conflicts(sessions[1]), false);
  assert.equal(conflicts(sessions[2]), true);
  assert.equal(conflicts(extra.duplicate), true);
  assert.equal(conflicts(extra.selfOverlap), false);
  assert.equal(conflicts(extra.shortOverlap), true);
});

nodeTest(
  "resolveSessionTarget handles prefixes, ambiguity, self-overlap, and blank targets",
  () => {
    const tooShort = resolveSessionTarget(sessions, "abcdefg");
    assert.equal(tooShort.status, "prefix_too_short");
    assert.deepEqual(
      tooShort.matches.map((session) => session.id).sort(),
      [sessions[0].id, sessions[1].id].sort(),
    );

    assert.deepEqual(resolveSessionTarget(sessions, "abcdefgi").target, sessions[1]);

    const ambiguous = resolveSessionTarget(sessions, "abcdefgh");
    assert.equal(ambiguous.status, "ambiguous");
    assert.deepEqual(
      ambiguous.matches.map((session) => session.id).sort(),
      [sessions[0].id, sessions[2].id].sort(),
    );

    const unsafeShortName = [
      { id: "abcdefghi-1111-2222-3333-444444444444", name: "worker" },
      { id: "xyz00000-1111-2222-3333-444444444444", name: "abcdefg" },
    ] as const;
    const unsafeAmbiguous = resolveSessionTarget(unsafeShortName, "abcdefg");
    assert.equal(unsafeAmbiguous.status, "ambiguous");
    assert.deepEqual(
      unsafeAmbiguous.matches.map((session) => session.id).sort(),
      [unsafeShortName[0].id, unsafeShortName[1].id].sort(),
    );

    const selfOverlap = [{ id: "abcdefghi-1111-2222-3333-444444444444", name: "abc" }];
    const exactSelf = resolveSessionTarget(selfOverlap, "abc");
    assert.equal(exactSelf.status, "found");
    assert.equal(exactSelf.target, selfOverlap[0]);

    const blankPeers = [{ id: "abc", name: " " }, { id: "def" }];
    for (const target of ["", " \t "]) {
      assert.deepEqual(resolveSessionTarget(blankPeers, target), { status: "none", matches: [] });
    }
  },
);

nodeTest("filterProjectSessions includes the current checkout and linked worktrees only", () => {
  const projectSessions = filterProjectSessions(
    [
      { id: "current", cwd: "/repo", projectId: "project-a" },
      { id: "same-cwd", cwd: "/repo", projectId: "cwd-fallback" },
      { id: "worktree", cwd: "/worktrees/feature", projectId: "project-a" },
      { id: "unrelated", cwd: "/other", projectId: "project-b" },
    ],
    "current",
  );

  assert.deepEqual(
    projectSessions.map((session) => session.id),
    ["current", "same-cwd", "worktree"],
  );
  assert.deepEqual(filterProjectSessions(projectSessions, "missing"), []);
});

nodeTest("device project listings match only canonical origin, preserving disambiguation", () => {
  const repoKey = "a".repeat(64);
  const projectId = "b".repeat(64);
  const row = { cwd: "/checkout", model: "fixture", gitRepo: "backend", projectId };
  const peers = [
    { ...row, id: "abcdef01234", name: "wrong-origin", repoKey: "c".repeat(64) },
    { ...row, id: "abcdef01235", name: "right-origin", projectId: "d".repeat(64), repoKey },
    { ...row, id: "other-peer", name: "no-origin" },
  ] as const;
  const listings = [{ device: "desk", sessions: peers, now: 42 }];
  const filtered = formatDeviceListings(listings, "", { scope: "project", repoKey });
  assert.match(filtered, /right-origin@desk \(abcdef01235@desk\)/u);
  assert.doesNotMatch(filtered, /wrong-origin|no-origin/u);
  const noKey = formatDeviceListings(listings, "", { scope: "project" });
  assert.match(noKey, /0 of 3.*no Git origin identity/u);
  assert.doesNotMatch(noKey, /no Pi session is connected/u);
  const clone = { ...peers[1], id: "clone", cwd: "/different", projectId };
  assert.deepEqual(
    filterProjectSessions([...peers, clone], "abcdef01235").map(({ id }) => id),
    [...peers.map(({ id }) => id), "clone"],
  );
});

nodeTest(
  "formatSessionListSections tags case-folded duplicates across hidden projects, not unique or empty names",
  () => {
    const listing = formatSessionListSections(
      [
        makePeer("aaaaaaaa-1111", " Worker ", "/repo", { projectId: "project-a" }),
        makePeer("bbbbbbbb-1111", "worker\t", "/other", { projectId: "project-b" }),
        makePeer("cccccccc-1111", "solo", "/repo", { projectId: "project-a" }),
        makePeer("dddddddd-1111", "", "/repo", { projectId: "project-a" }),
        makePeer("eeeeeeee-1111", "  ", "/repo", { projectId: "project-a" }),
      ],
      "aaaaaaaa-1111",
      { scope: "project" },
    );

    assert.match(listing, /• Worker \(aaaaaaaa\) — \/repo \(fixture\) \[self, target:aaaaaaaa\]/u);
    assert.match(listing, /▸ \/repo \[same cwd\]/u);
    assert.match(listing, /• solo \(cccccccc\) \(fixture\)/u);
    assert.match(listing, /• Unnamed session \(dddddddd\) \(fixture\)/u);
    assert.match(listing, /• Unnamed session \(eeeeeeee\) \(fixture\)/u);
    assert.match(listing, /1 session in other projects hidden/u);
    assert.doesNotMatch(listing, /target:(?:bbbbbbbb|cccccccc|dddddddd|eeeeeeee)/u);
  },
);

nodeTest(
  "formatSessionListSections lists mains by project then name, then counts the caller's children",
  () => {
    const project = "a".repeat(64);
    const child = { rootSessionId: "lead-root", parentSessionId: "lead-root" };
    // Broker order: mains and children interleaved, as registration left them.
    const group = [
      makePeer("lead0000-1", "lead", "/work/api", {
        projectId: project,
        rootSessionId: "lead-root",
      }),
      makePeer("kid10000-1", "kid-idle", "/work/api", { ...child, status: "idle" }),
      makePeer("zeta0000-1", "zeta", "/work/web", { projectId: "b".repeat(64) }),
      makePeer("kid20000-1", "kid-busy", "/work/web", { ...child, status: "thinking" }),
      makePeer("beta0000-1", "Beta", "/worktrees/api-fix", { projectId: project }),
      makePeer("remote-0001", "bridge-bot", "/work"),
      makePeer("kid30000-1", " kid-unknown ", "/work/api", child),
      makePeer("alph0000-1", "alpha", "/work/api", { projectId: project }),
      makePeer("kid40000-1", "kid-idle-2", "/work/api", { ...child, status: "idle" }),
    ];
    const rowNames = (block = "") => [...block.matchAll(/^• (.+?) \(/gmu)].map((match) => match[1]);
    const counted = /^\*\*Child sessions in your group \(4: 2 idle, 1 busy, 1 unknown\):\*\*/u;

    const [current, mains, summary] = formatSessionListSections(group, "lead0000-1").split("\n\n");
    assert.deepEqual(rowNames(current), ["lead"]);
    assert.match(mains ?? "", /^\*\*Other main sessions \(4\):\*\*\n/u);
    // Beta's worktree path sorts last, but it shares alpha's project, so it sits beside alpha.
    assert.deepEqual(rowNames(mains), ["bridge-bot", "alpha", "Beta", "zeta"]);
    assert.match(summary ?? "", counted);
    assert.deepEqual(rowNames(summary), []);
    assert.ok((summary ?? "").includes('`intercom({ action: "list", children: true })`'));

    const [, , rows] = formatSessionListSections(group, "lead0000-1", { children: true }).split(
      "\n\n",
    );
    assert.match(rows ?? "", counted);
    assert.deepEqual(rowNames(rows), ["kid-idle", "kid-idle-2", "kid-unknown", "kid-busy"]);

    const projectOnly = formatSessionListSections(group, "lead0000-1", { scope: "project" });
    assert.match(projectOnly, /\*\*Child sessions in your group \(3: 2 idle, 1 unknown\):\*\* /u);
    assert.ok(
      projectOnly.includes('`intercom({ action: "list", scope: "project", children: true })`'),
    );

    const mainsOnly = group.filter((session) => session.parentSessionId === undefined);
    assert.doesNotMatch(formatSessionListSections(mainsOnly, "lead0000-1"), /child sessions/iu);
    assert.match(
      formatSessionListSections(mainsOnly, "lead0000-1", { children: true }),
      /\n\n\*\*Child sessions in your group \(0\):\*\*$/u,
    );
  },
);

nodeTest(
  "formatSessionListSections renders git metadata, activity, errors, and claim ages while omitting boilerplate",
  (t) => {
    const now = 1_000_000_000;
    t.mock.timers.enable({ apis: ["Date"], now });
    const listing = formatSessionListSections(
      [
        makePeer("aaaaaaaa-1111", "branch-peer", "/worktrees/psa-203", {
          gitRepo: "pi-subagents",
          gitBranch: "feat/psa-203",
          workingOn: "PSA-203 session visibility",
          status: "idle",
          startedAt: now - 45_000,
          lastSeen: now - 2_000,
          lastIntercomActivity: 0,
        }),
        makePeer("bbbbbbbb-1111", "older-worker", "/worktrees/psa-203", {
          gitRepo: "pi-subagents",
          gitBranch: "feat/psa-203",
          workingOn: "fixing auth",
          workingOnUpdatedAt: now - 15 * 60_000,
          status: "idle",
          startedAt: now - 7_200_000,
          lastSeen: now - 5_000,
          lastIntercomActivity: now - 120_000,
          lastTurnError: "401 Unauthorized",
        }),
        makePeer("cccccccc-1111", "detached-peer", "/worktrees/detached", {
          gitRepo: "pi-subagents",
          gitBranch: "a1b2c3d",
          status: "idle",
          startedAt: 0,
          lastSeen: now - 3_000,
          lastIntercomActivity: 0,
        }),
        makePeer("dddddddd-1111", "stale-claim-peer", "/tmp/scratch", {
          workingOn: "old migration",
          workingOnUpdatedAt: now - 2 * 3_600_000,
          status: "idle",
          lastSeen: now - 4_000,
          lastIntercomActivity: 0,
        }),
        makePeer("eeeeeeee-1111", "plain-peer", "/tmp/plain", {
          status: "idle",
          lastSeen: now - 4_000,
          lastIntercomActivity: 0,
        }),
      ],
      "aaaaaaaa-1111",
    );

    const rowFor = (name: string): string => {
      const line = listing.split("\n").find((entry) => entry.startsWith(`• ${name} (`));
      assert.ok(line !== undefined, `Expected row for ${name}`);
      return line;
    };

    const branchRow = rowFor("branch-peer");
    assert.ok(branchRow.includes("git: pi-subagents (feat/psa-203)"));
    assert.ok(branchRow.includes("self"));
    assert.ok(branchRow.includes("working_on:PSA-203 session visibility"));
    assert.equal(branchRow.includes("last_turn_error:"), false);

    const olderRow = rowFor("older-worker");
    assert.ok(olderRow.includes("git: pi-subagents (feat/psa-203)"));
    assert.ok(olderRow.includes("same cwd"));
    assert.ok(olderRow.includes("working_on:fixing auth (15m)"));
    assert.ok(olderRow.includes("last_intercom_activity:2m ago"));
    assert.ok(olderRow.includes("last_turn_error:401 Unauthorized"));

    const detachedRow = rowFor("detached-peer");
    assert.ok(detachedRow.includes("git: pi-subagents (a1b2c3d)"));
    assert.equal(detachedRow.includes("working_on:"), false);

    const staleClaimRow = rowFor("stale-claim-peer");
    assert.ok(staleClaimRow.includes("working_on:old migration (2h)"));
    assert.equal(staleClaimRow.includes("git:"), false);

    const plainRow = rowFor("plain-peer");
    assert.equal(plainRow.includes("git:"), false);
    assert.equal(plainRow.includes("working_on:"), false);

    assert.doesNotMatch(listing, /worker_started:|state:|last_intercom_activity:none|last_seen:/u);
  },
);

nodeTest(
  "formatSessionListSections groups same-worktree peers, shortens $HOME, and folds stale idle children unless filtered",
  (t) => {
    const now = 2_000_000_000;
    t.mock.timers.enable({ apis: ["Date"], now });
    const repoCwd = path.join(os.homedir(), "Projects", "pi-subagents");
    const rootId = "lead-root";
    const make = (id: string, name: string, extra: Partial<SessionInfo> = {}): SessionInfo =>
      makePeer(id, name, repoCwd, {
        model: "claude-opus-4-6",
        projectId: "proj-1",
        gitRepo: "pi-subagents",
        gitBranch: "perf/intercom",
        status: "idle",
        lastSeen: now - 5_000,
        lastIntercomActivity: 0,
        startedAt: now - 3_600_000,
        ...extra,
      });

    const group: SessionInfo[] = [
      make("lead0000-1", "lead", { rootSessionId: rootId }),
      make("peer1000-1", "worker-a", { status: "tool:bash", workingOn: "track 3" }),
      make("peer2000-1", "worker-b", { lastTurnError: "429 rate limit" }),
      make("kid10000-1", "kid-active", {
        rootSessionId: rootId,
        parentSessionId: rootId,
        status: "thinking",
        lastSeen: now - 30 * 60_000,
      }),
      make("kid20000-1", "kid-fresh-idle", {
        rootSessionId: rootId,
        parentSessionId: rootId,
        status: "idle",
        lastSeen: now - 2 * 60_000,
      }),
      make("kid30000-1", "kid-stale-1", {
        rootSessionId: rootId,
        parentSessionId: rootId,
        status: "idle",
        lastSeen: now - 20 * 60_000,
      }),
      make("kid40000-1", "kid-stale-2", {
        rootSessionId: rootId,
        parentSessionId: rootId,
        status: "idle",
        lastSeen: now - 45 * 60_000,
      }),
    ];

    const expanded = formatSessionListSections(group, "lead0000-1", { children: true });
    assert.match(
      expanded,
      /▸ git: pi-subagents \(perf\/intercom\) · ~\/Projects\/pi-subagents \[same cwd\]/u,
    );
    assert.equal(
      expanded.split("~/Projects/pi-subagents").length - 1,
      3,
      "self + main group header + child group header (deduped across peers in each group)",
    );
    assert.doesNotMatch(
      expanded,
      /Native session cwd:|state:|last_intercom_activity:none|worker_started:|\*\*Delivery:\*\*|self target unavailable/u,
    );
    assert.match(expanded, /working_on:track 3/u);
    assert.match(expanded, /last_turn_error:429 rate limit/u);
    assert.match(expanded, /• kid-active \(/u);
    assert.match(expanded, /• kid-fresh-idle \(/u);
    assert.doesNotMatch(expanded, /• kid-stale-1 \(/u);
    assert.doesNotMatch(expanded, /• kid-stale-2 \(/u);
    assert.match(expanded, /2 idle children unseen >10m folded/u);

    const searched = formatSessionListSections(group, "lead0000-1", { query: "kid-stale" });
    assert.match(searched, /• kid-stale-1 \(kid30000\).*last_seen:20m ago/u);
    assert.match(searched, /• kid-stale-2 \(kid40000\).*last_seen:45m ago/u);
  },
);

nodeTest(
  "formatDeviceListings prints one block per device: name@device rows, no sessions, each failure",
  () => {
    // A fixed device clock far from this machine's: ages must come from the device's `now`.
    const now = 1_000_000_000;
    const busy = {
      status: "tool:bash",
      lastSeen: now - 5_000,
      lastIntercomActivity: 0,
    };
    const laptop = {
      device: "laptop",
      now,
      sessions: [
        makePeer("pi-bbbbbbbb1", "web-build", "/work/web", busy),
        makePeer("pi-aaaaaaaa1", "api-fix", "/work/api", {
          status: "idle",
          startedAt: now - 1_800_000,
          lastSeen: now - 7_200_000,
          lastIntercomActivity: now - 120_000,
        }),
        makePeer("pi-cccccccc1", "Web-Build", "/work/web", busy),
      ],
    };
    const listings = [
      laptop,
      { device: "desk", now, sessions: [] },
      { device: "phone", failure: "unreachable (connect to host phone port 22: timed out)" },
      { device: "old-box", failure: "not listed: its pi-subagents has no cross-device command" },
      { device: "idle-box", now, sessions: [], idle: true as const },
    ];
    const footer = "**Other devices:** send and last use the targets above, which end in @device.";
    assert.equal(
      formatDeviceListings(listings),
      [
        "**Main sessions on laptop (3):**",
        "• api-fix@laptop (pi-aaaaa@laptop) — /work/api (fixture) [idle, last_intercom_activity:2m ago, last_seen:2h ago]",
        "▸ /work/web",
        "• web-build@laptop (pi-bbbbb@laptop) (fixture) [tool:bash, target:pi-bbbbb@laptop]",
        "• Web-Build@laptop (pi-ccccc@laptop) (fixture) [tool:bash, target:pi-ccccc@laptop]",
        "",
        "**Main sessions on desk (0):** no sessions listed.",
        "",
        "**phone:** unreachable (connect to host phone port 22: timed out)",
        "",
        "**old-box:** not listed: its pi-subagents has no cross-device command",
        "",
        "**Main sessions on idle-box (0):** no Pi session is connected there.",
        "",
        footer,
      ].join("\n"),
    );
    assert.equal(
      formatDeviceListings(listings.slice(0, 2), " API "),
      [
        '**Main sessions on laptop matching "API" (1 of 3):**',
        "• api-fix@laptop (pi-aaaaa@laptop) — /work/api (fixture) [idle, last_intercom_activity:2m ago, last_seen:2h ago]",
        "",
        "**Main sessions on desk (0):** no sessions listed.",
        "",
        footer,
      ].join("\n"),
    );
    // A filter copied from a printed row ends in `@device` and finds that row on that device only.
    for (const copied of ["api-fix@laptop", "PI-AAAAA@Laptop"]) {
      assert.equal(
        formatDeviceListings([laptop, { ...laptop, device: "desk" }], copied),
        [
          `**Main sessions on laptop matching ${JSON.stringify(copied)} (1 of 3):**`,
          "• api-fix@laptop (pi-aaaaa@laptop) — /work/api (fixture) [idle, last_intercom_activity:2m ago, last_seen:2h ago]",
          "",
          `**Main sessions on desk matching ${JSON.stringify(copied)} (0 of 3):**`,
          "",
          footer,
        ].join("\n"),
      );
    }
  },
);
