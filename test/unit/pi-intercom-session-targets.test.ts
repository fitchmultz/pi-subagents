import "../support/isolated-home.ts";
import { test as nodeTest } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  filterProjectSessions,
  formatSessionTarget,
  resolveSessionGitContext,
  resolveSessionProjectId,
  resolveSessionTarget,
  targetDisplayName,
} from "../../src/pi-intercom/session-targets.ts";
import {
  formatDeviceListings,
  formatSessionListSections,
} from "../../src/pi-intercom/ui/session-format.ts";
import type { SessionInfo } from "../../src/pi-intercom/types.ts";

const sessions = [
  { id: "abcdefgh-1111-2222-3333-444444444444", name: "worker" },
  { id: "abcdefgi-1111-2222-3333-444444444444", name: "reviewer" },
  { id: "xyz00000-1111-2222-3333-444444444444", name: "abcdefgh" },
] as const;

nodeTest("formatSessionTarget returns the shortest safe prefix across ids and names", () => {
  assert.equal(formatSessionTarget(sessions[0], sessions), "abcdefgh-");
  assert.equal(formatSessionTarget(sessions[1], sessions), "abcdefgi");
});

nodeTest("targetDisplayName adds a safe target when a name collides with another id prefix", () => {
  assert.equal(targetDisplayName(sessions[2], sessions), "abcdefgh (xyz00000)");
});

nodeTest("resolveSessionTarget rejects too-short id prefixes with a specific status", () => {
  const resolution = resolveSessionTarget(sessions, "abcdefg");
  assert.equal(resolution.status, "prefix_too_short");
  assert.deepEqual(
    resolution.matches.map((session) => session.id).sort(),
    [sessions[0].id, sessions[1].id].sort(),
  );
});

nodeTest("resolveSessionTarget resolves safe prefixes and reports name-prefix ambiguity", () => {
  assert.deepEqual(resolveSessionTarget(sessions, "abcdefgi").target, sessions[1]);
  const ambiguous = resolveSessionTarget(sessions, "abcdefgh");
  assert.equal(ambiguous.status, "ambiguous");
  assert.deepEqual(
    ambiguous.matches.map((session) => session.id).sort(),
    [sessions[0].id, sessions[2].id].sort(),
  );
});

nodeTest("resolveSessionTarget accepts an exact short name that only overlaps its own id", () => {
  const selfOverlap = [{ id: "abcdefghi-1111-2222-3333-444444444444", name: "abc" }];
  const resolution = resolveSessionTarget(selfOverlap, "abc");
  assert.equal(resolution.status, "found");
  assert.equal(resolution.target, selfOverlap[0]);
});

nodeTest("resolveSessionProjectId matches a repository and linked worktree", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "pi-intercom-project-"));
  try {
    const repo = path.join(root, "repo");
    const branchWorktree = path.join(root, "branch-worktree");
    const detachedWorktree = path.join(root, "feature-worktree");
    mkdirSync(path.join(repo, "src"), { recursive: true });
    writeFileSync(path.join(repo, "README.md"), "test\n");
    execFileSync("git", ["init", "-q", "-b", "main", repo], { stdio: "ignore" });
    execFileSync("git", ["-C", repo, "add", "."], { stdio: "ignore" });
    execFileSync(
      "git",
      [
        "-C",
        repo,
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.com",
        "commit",
        "-qm",
        "initial",
      ],
      { stdio: "ignore" },
    );
    execFileSync(
      "git",
      ["-C", repo, "worktree", "add", "-q", "-b", "feat/visibility", branchWorktree, "HEAD"],
      {
        stdio: "ignore",
      },
    );
    execFileSync(
      "git",
      ["-C", repo, "worktree", "add", "-q", "--detach", detachedWorktree, "HEAD"],
      { stdio: "ignore" },
    );
    mkdirSync(path.join(branchWorktree, "src"), { recursive: true });
    mkdirSync(path.join(detachedWorktree, "src"), { recursive: true });
    const headSha = execFileSync("git", ["-C", repo, "rev-parse", "--short", "HEAD"], {
      encoding: "utf8",
    }).trim();
    const unrelated = path.join(root, "unrelated");
    mkdirSync(unrelated, { recursive: true });

    assert.equal(
      await resolveSessionProjectId(path.join(repo, "src")),
      await resolveSessionProjectId(path.join(detachedWorktree, "src")),
    );
    assert.notEqual(await resolveSessionProjectId(repo), await resolveSessionProjectId(unrelated));

    const mainContext = await resolveSessionGitContext(path.join(repo, "src"));
    const branchContext = await resolveSessionGitContext(path.join(branchWorktree, "src"));
    const detachedContext = await resolveSessionGitContext(path.join(detachedWorktree, "src"));
    const nonGitContext = await resolveSessionGitContext(unrelated);

    assert.equal(mainContext.cwd, path.join(repo, "src"));
    assert.equal(branchContext.cwd, path.join(branchWorktree, "src"));
    assert.equal(detachedContext.cwd, path.join(detachedWorktree, "src"));
    assert.equal(nonGitContext.cwd, unrelated);
    assert.equal(mainContext.projectId, branchContext.projectId);
    assert.equal(mainContext.projectId, detachedContext.projectId);
    assert.equal(mainContext.gitRepo, "repo");
    assert.equal(mainContext.gitBranch, "main");
    assert.equal(branchContext.gitRepo, "repo");
    assert.equal(branchContext.gitBranch, "feat/visibility");
    assert.equal(detachedContext.gitRepo, "repo");
    assert.equal(detachedContext.gitBranch, headSha);
    assert.equal(nonGitContext.gitRepo, undefined);
    assert.equal(nonGitContext.gitBranch, undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

nodeTest("resolveSessionProjectId ignores inherited Git repository overrides", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "pi-intercom-git-env-"));
  const previous = new Map(
    ["GIT_DIR", "GIT_COMMON_DIR", "GIT_WORK_TREE"].map((key) => [key, process.env[key]]),
  );
  try {
    const first = path.join(root, "first");
    const second = path.join(root, "second");
    execFileSync("git", ["init", "-q", first], { stdio: "ignore" });
    execFileSync("git", ["init", "-q", second], { stdio: "ignore" });
    process.env.GIT_DIR = path.join(first, ".git");
    process.env.GIT_COMMON_DIR = path.join(first, ".git");
    process.env.GIT_WORK_TREE = first;

    assert.notEqual(await resolveSessionProjectId(first), await resolveSessionProjectId(second));
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
    rmSync(root, { recursive: true, force: true });
  }
});

nodeTest(
  "session Git discovery skips subprocesses outside a checkout and respects the ceiling",
  async (t) => {
    const root = mkdtempSync(path.join(tmpdir(), "pi-intercom-git-cwd-"));
    const previousPath = process.env.PATH;
    const previousGitDir = process.env.GIT_DIR;
    const previousCeiling = process.env.GIT_CEILING_DIRECTORIES;
    // The PATH fixture is a POSIX executable script.
    if (process.platform === "win32") {
      t.skip("requires a POSIX executable script");
      rmSync(root, { recursive: true, force: true });
      return;
    }
    try {
      const fakeBin = path.join(root, "bin");
      const project = path.join(root, "checkout", "ceiling", "untrusted-project");
      const capturedCwd = path.join(root, "cwd.txt");
      mkdirSync(fakeBin, { recursive: true });
      mkdirSync(project, { recursive: true });
      writeFileSync(
        path.join(fakeBin, "git"),
        `#!/usr/bin/env node\nrequire("node:fs").writeFileSync(${JSON.stringify(capturedCwd)}, process.cwd());\nconsole.log(${JSON.stringify(path.join(root, "common.git"))});\n`,
        { mode: 0o755 },
      );
      process.env.PATH = `${fakeBin}${path.delimiter}${previousPath ?? ""}`;
      delete process.env.GIT_DIR;
      delete process.env.GIT_CEILING_DIRECTORIES;

      const outside = await resolveSessionGitContext(project);
      assert.equal(outside.gitRepo, undefined);
      assert.equal(existsSync(capturedCwd), false, "no Git command ran");

      writeFileSync(path.join(root, "checkout", ".git"), "gitdir: elsewhere\n");
      process.env.GIT_CEILING_DIRECTORIES = realpathSync(path.dirname(project));
      assert.equal(await resolveSessionProjectId(project), outside.projectId);
      assert.equal(existsSync(capturedCwd), false, "the checkout was above the discovery ceiling");

      delete process.env.GIT_CEILING_DIRECTORIES;
      await resolveSessionProjectId(project);
      assert.equal(readFileSync(capturedCwd, "utf8"), path.dirname(process.execPath));

      rmSync(capturedCwd);
      rmSync(path.join(root, "checkout", ".git"));
      process.env.GIT_DIR = path.join(root, "explicit.git");
      await resolveSessionProjectId(project);
      assert.ok(existsSync(capturedCwd), "an explicit Git directory still triggers Git");
    } finally {
      if (previousPath === undefined) {
        delete process.env.PATH;
      } else {
        process.env.PATH = previousPath;
      }
      if (previousGitDir === undefined) {
        delete process.env.GIT_DIR;
      } else {
        process.env.GIT_DIR = previousGitDir;
      }
      if (previousCeiling === undefined) {
        delete process.env.GIT_CEILING_DIRECTORIES;
      } else {
        process.env.GIT_CEILING_DIRECTORIES = previousCeiling;
      }
      rmSync(root, { recursive: true, force: true });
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

nodeTest("resolveSessionTarget rejects exact names that are unsafe too-short id prefixes", () => {
  const unsafe = [
    { id: "abcdefghi-1111-2222-3333-444444444444", name: "worker" },
    { id: "xyz00000-1111-2222-3333-444444444444", name: "abcdefg" },
  ] as const;
  const ambiguous = resolveSessionTarget(unsafe, "abcdefg");
  assert.equal(ambiguous.status, "ambiguous");
  assert.deepEqual(
    ambiguous.matches.map((session) => session.id).sort(),
    [unsafe[0].id, unsafe[1].id].sort(),
  );
});

nodeTest(
  "formatSessionListSections tags case-folded duplicates across hidden projects, not unique or empty names",
  () => {
    const session = (id: string, name: string, cwd: string, projectId: string) => ({
      id,
      name,
      cwd,
      projectId,
      model: "fixture",
    });
    const listing = formatSessionListSections(
      [
        session("aaaaaaaa-1111", "Worker", "/repo", "project-a"),
        session("bbbbbbbb-1111", "worker", "/other", "project-b"),
        session("cccccccc-1111", "solo", "/repo", "project-a"),
        session("dddddddd-1111", "", "/repo", "project-a"),
        session("eeeeeeee-1111", "", "/repo", "project-a"),
      ],
      "aaaaaaaa-1111",
      { scope: "project" },
    );

    assert.match(listing, /• Worker \(aaaaaaaa\) — .*\[self, target:aaaaaaaa, /);
    assert.match(listing, /• solo \(cccccccc\) — /);
    assert.match(listing, /• Unnamed session \(dddddddd\) — /);
    assert.match(listing, /• Unnamed session \(eeeeeeee\) — /);
    assert.match(listing, /1 session in other projects hidden/);
    assert.doesNotMatch(listing, /target:(?:bbbbbbbb|cccccccc|dddddddd|eeeeeeee)/);
  },
);

nodeTest(
  "formatSessionListSections lists mains by project then name, then counts the caller's children",
  () => {
    const project = "a".repeat(64);
    const child = { rootSessionId: "lead-root", parentSessionId: "lead-root" };
    const peer = (id: string, name: string, cwd: string, extra: Partial<SessionInfo> = {}) => ({
      id,
      name,
      cwd,
      model: "fixture",
      ...extra,
    });
    // Broker order: mains and children interleaved, as registration left them.
    const group = [
      peer("lead0000-1", "lead", "/work/api", { projectId: project, rootSessionId: "lead-root" }),
      peer("kid10000-1", "kid-idle", "/work/api", { ...child, status: "idle" }),
      peer("zeta0000-1", "zeta", "/work/web", { projectId: "b".repeat(64) }),
      peer("kid20000-1", "kid-busy", "/work/web", { ...child, status: "thinking" }),
      peer("beta0000-1", "Beta", "/worktrees/api-fix", { projectId: project }),
      peer("remote-0001", "bridge-bot", "/work"),
      peer("kid30000-1", "kid-unknown", "/work/api", child),
      peer("alph0000-1", "alpha", "/work/api", { projectId: project }),
      peer("kid40000-1", "kid-idle-2", "/work/api", { ...child, status: "idle" }),
    ];
    const rowNames = (block = "") => [...block.matchAll(/^• (.+?) \(/gm)].map((match) => match[1]);
    const counted = /^\*\*Child sessions in your group \(4: 2 idle, 1 busy, 1 unknown\):\*\*/;

    const [current, mains, summary] = formatSessionListSections(group, "lead0000-1").split("\n\n");
    assert.deepEqual(rowNames(current), ["lead"]);
    assert.match(mains ?? "", /^\*\*Other main sessions \(4\):\*\*\n/);
    // Beta's worktree path sorts last, but it shares alpha's project, so it sits beside alpha.
    assert.deepEqual(rowNames(mains), ["bridge-bot", "alpha", "Beta", "zeta"]);
    assert.match(summary ?? "", counted);
    assert.deepEqual(rowNames(summary), []);
    assert.ok((summary ?? "").includes('`intercom({ action: "list", children: true })`'));

    const [, , rows] = formatSessionListSections(group, "lead0000-1", { children: true }).split(
      "\n\n",
    );
    assert.match(rows ?? "", counted);
    assert.deepEqual(rowNames(rows), ["kid-idle", "kid-busy", "kid-unknown", "kid-idle-2"]);

    const projectOnly = formatSessionListSections(group, "lead0000-1", { scope: "project" });
    assert.match(projectOnly, /\*\*Child sessions in your group \(3: 2 idle, 1 unknown\):\*\* /);
    assert.ok(
      projectOnly.includes('`intercom({ action: "list", scope: "project", children: true })`'),
    );

    const mainsOnly = group.filter((session) => session.parentSessionId === undefined);
    assert.doesNotMatch(formatSessionListSections(mainsOnly, "lead0000-1"), /child sessions/i);
    assert.match(
      formatSessionListSections(mainsOnly, "lead0000-1", { children: true }),
      /\n\n\*\*Child sessions in your group \(0\):\*\*\n\n/,
    );
  },
);

nodeTest(
  "formatSessionListSections renders worker_started age when startedAt is positive and omits absent or zero values",
  (t) => {
    const now = 1_000_000_000;
    t.mock.timers.enable({ apis: ["Date"], now });
    const listing = formatSessionListSections(
      [
        {
          id: "aaaaaaaa-1111",
          name: "restarted-main",
          cwd: "/repo",
          model: "fixture",
          status: "idle",
          startedAt: now - 45_000,
          lastSeen: now - 2_000,
          lastIntercomActivity: 0,
        },
        {
          id: "bbbbbbbb-1111",
          name: "older-worker",
          cwd: "/repo",
          model: "fixture",
          status: "idle",
          startedAt: now - 7_200_000,
          lastSeen: now - 5_000,
          lastIntercomActivity: now - 120_000,
          lastTurnError: "401 Unauthorized",
        },
        {
          id: "cccccccc-1111",
          name: "legacy-peer",
          cwd: "/repo",
          model: "fixture",
          startedAt: 0,
        },
      ],
      "aaaaaaaa-1111",
    );

    assert.match(
      listing,
      /• restarted-main \(aaaaaaaa\) — .*\[self, idle, state:idle, last_intercom_activity:none, last_seen:2s ago, worker_started:45s ago\]/,
    );
    assert.match(
      listing,
      /• older-worker \(bbbbbbbb\) — .*\[same native session cwd, idle, state:idle, last_intercom_activity:2m ago, last_seen:5s ago, worker_started:2h ago, last_turn_error:401 Unauthorized\]/,
    );
    assert.doesNotMatch(listing, /• legacy-peer[^\n]*worker_started:/);
    assert.doesNotMatch(listing, /• restarted-main[^\n]*last_turn_error:/);
  },
);

nodeTest(
  "formatSessionListSections renders git repo/branch and working_on claims when present and omits them when absent",
  (t) => {
    const now = 1_000_000_000;
    t.mock.timers.enable({ apis: ["Date"], now });
    const listing = formatSessionListSections(
      [
        {
          id: "aaaaaaaa-1111",
          name: "branch-peer",
          cwd: "/worktrees/psa-203",
          model: "fixture",
          gitRepo: "pi-subagents",
          gitBranch: "feat/psa-203",
          workingOn: "PSA-203 session visibility",
          status: "idle",
          lastSeen: now - 2_000,
          lastIntercomActivity: 0,
        },
        {
          id: "bbbbbbbb-1111",
          name: "detached-peer",
          cwd: "/worktrees/detached",
          model: "fixture",
          gitRepo: "pi-subagents",
          gitBranch: "a1b2c3d",
          status: "idle",
          lastSeen: now - 3_000,
          lastIntercomActivity: 0,
        },
        {
          id: "cccccccc-1111",
          name: "plain-peer",
          cwd: "/tmp/scratch",
          model: "fixture",
          status: "idle",
          lastSeen: now - 4_000,
          lastIntercomActivity: 0,
        },
      ],
      "aaaaaaaa-1111",
    );

    assert.match(
      listing,
      /• branch-peer \(aaaaaaaa\) — Native session cwd: \/worktrees\/psa-203 \(fixture\) · git: pi-subagents \(feat\/psa-203\) \[self, idle, working_on:PSA-203 session visibility, state:idle/,
    );
    assert.match(
      listing,
      /• detached-peer \(bbbbbbbb\) — Native session cwd: \/worktrees\/detached \(fixture\) · git: pi-subagents \(a1b2c3d\) \[idle, state:idle/,
    );
    assert.doesNotMatch(listing, /• detached-peer[^\n]*working_on:/);
    assert.doesNotMatch(listing, /• plain-peer[^\n]*git:/);
    assert.doesNotMatch(listing, /• plain-peer[^\n]*working_on:/);
  },
);

nodeTest(
  "formatDeviceListings prints one block per device: name@device rows, no sessions, each failure",
  () => {
    // A fixed device clock far from this machine's: ages must come from the device's `now`.
    const now = 1_000_000_000;
    const peer = (id: string, name: string, cwd: string, extra: Partial<SessionInfo>) => ({
      id,
      name,
      cwd,
      model: "fixture",
      ...extra,
    });
    const busy = {
      status: "tool:bash",
      lastSeen: now - 5_000,
      lastIntercomActivity: 0,
    };
    const laptop = {
      device: "laptop",
      now,
      sessions: [
        peer("pi-bbbbbbbb1", "web-build", "/work/web", busy),
        peer("pi-aaaaaaaa1", "api-fix", "/work/api", {
          status: "idle",
          startedAt: now - 1_800_000,
          lastSeen: now - 7_200_000,
          lastIntercomActivity: now - 120_000,
        }),
        peer("pi-cccccccc1", "Web-Build", "/work/web", busy),
      ],
    };
    const listings = [
      laptop,
      { device: "desk", now, sessions: [] },
      { device: "phone", failure: "unreachable (connect to host phone port 22: timed out)" },
      { device: "old-box", failure: "not listed: its pi-subagents has no cross-device command" },
    ];
    const busyTags = "state:busy, last_intercom_activity:none, last_seen:5s ago";
    const footer =
      "**Other devices:** send reaches a main there by its target above, which ends in @device. last reads only the sessions of this device.";
    assert.equal(
      formatDeviceListings(listings),
      [
        "**Main sessions on laptop (3):**",
        "• api-fix@laptop (pi-aaaaa@laptop) — Native session cwd: /work/api (fixture) [idle, state:idle, last_intercom_activity:2m ago, last_seen:2h ago, worker_started:30m ago]",
        `• web-build@laptop (pi-bbbbb@laptop) — Native session cwd: /work/web (fixture) [tool:bash, target:pi-bbbbb@laptop, ${busyTags}]`,
        `• Web-Build@laptop (pi-ccccc@laptop) — Native session cwd: /work/web (fixture) [tool:bash, target:pi-ccccc@laptop, ${busyTags}]`,
        "",
        "**Main sessions on desk (0):** no Pi session is connected there.",
        "",
        "**phone:** unreachable (connect to host phone port 22: timed out)",
        "",
        "**old-box:** not listed: its pi-subagents has no cross-device command",
        "",
        footer,
      ].join("\n"),
    );
    assert.equal(
      formatDeviceListings(listings.slice(0, 2), " API "),
      [
        '**Main sessions on laptop matching "API" (1 of 3):**',
        "• api-fix@laptop (pi-aaaaa@laptop) — Native session cwd: /work/api (fixture) [idle, state:idle, last_intercom_activity:2m ago, last_seen:2h ago, worker_started:30m ago]",
        "",
        "**Main sessions on desk (0):** no Pi session is connected there.",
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
          "• api-fix@laptop (pi-aaaaa@laptop) — Native session cwd: /work/api (fixture) [idle, state:idle, last_intercom_activity:2m ago, last_seen:2h ago, worker_started:30m ago]",
          "",
          `**Main sessions on desk matching ${JSON.stringify(copied)} (0 of 3):**`,
          "",
          footer,
        ].join("\n"),
      );
    }
  },
);
