import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { describe as nodeDescribe, it as nodeIt } from "node:test";
import {
  hasProtectionBypassFlag,
  isHighImpactBash,
  parseSimpleCommands,
} from "../../src/agent/overseer-bash-gate.ts";
import { mutates } from "../../src/agent/overseer-mutations.ts";

nodeDescribe("overseer bash gate with sh-syntax AST and wrapper unwrapping", () => {
  nodeIt("gates stack merges and distinguishes actual admin overrides from operands", async () => {
    for (const prefix of ["gh", "gh-personal", "gh-work -R owner/repo"]) {
      const merge = `${prefix} stack merge`;
      assert.equal(await isHighImpactBash(merge), true, merge);
      assert.equal(await hasProtectionBypassFlag(merge), false);
      assert.equal(await hasProtectionBypassFlag(`${merge} --admin`), true, merge);
      assert.equal(await hasProtectionBypassFlag(`${merge} --body "--admin"`), false);
      assert.equal(await hasProtectionBypassFlag(`${merge} -- --admin`), false);
      assert.equal(await isHighImpactBash(`${prefix} stack view`), false);
    }
  });

  nodeIt("gates force-deleting a branch, including clustered short options", async () => {
    for (const flags of ["-df", "-fd", "-D", "-Dq", "--delete --force", "-d -f"]) {
      assert.equal(await isHighImpactBash(`git branch ${flags} old`), true, flags);
    }
    assert.equal(await isHighImpactBash("git branch -rD origin/old"), true);
    assert.equal(await isHighImpactBash("env git branch -qD old"), true);
    for (const flags of ["-d", "-f", "-- -df", "-- -Dq", "--list feature/df"]) {
      assert.equal(await isHighImpactBash(`git branch ${flags} old`), false, flags);
    }
  });

  nodeIt("recognizes explicit true admin flags only in option position", async () => {
    for (const merge of ["gh pr merge", "gh stack merge", "gh-personal stack merge"]) {
      assert.equal(await hasProtectionBypassFlag(`${merge} 7 --admin=true`), true);
      assert.equal(await hasProtectionBypassFlag(`${merge} 7 --admin=false`), false);
      assert.equal(await hasProtectionBypassFlag(`${merge} --body --admin=true`), false);
      assert.equal(await hasProtectionBypassFlag(`${merge} -- --admin=true`), false);
    }
  });

  nodeIt("unwraps env value-taking flags, assignments, -- delimiters, and env -S", async () => {
    for (const cmd of [
      "env -C /tmp git push --no-verify",
      "env --chdir /tmp git reset --hard HEAD~1",
      "env --chdir=/tmp git push origin main",
      "env -u HOME -P /usr/bin -a fakegit git push",
      "env --unset HOME --argv0 fakegit git clean -fd",
      "env -iu HOME -C/tmp FOO=1 git push",
      "env - git push origin main",
      "env -- git push origin main",
      "env -C /tmp -- FOO=1 git push origin main",
      "env -S 'FOO=1 git push --no-verify'",
      "env -S '-C /tmp git reset --hard HEAD~1'",
      "env --split-string 'FOO=1 gh pr merge 42 --admin'",
      "env --split-string='git commit --no-verify -m skip'",
      "env -iS 'git push origin main'",
      "env -S'FOO=1 git push'",
      "env -S 'git -C /tmp' push --no-verify",
      "env -S 'FOO=1' -- git push origin main",
      "env -S 'bash -lc \"git push origin main\"'",
    ]) {
      assert.equal(await isHighImpactBash(cmd), true, `isHighImpactBash: ${cmd}`);
    }

    for (const cmd of [
      "env -C /tmp git push --no-verify",
      "env -S 'FOO=1 git push --no-verify'",
      "env --split-string 'FOO=1 gh pr merge 42 --admin'",
      "env --split-string='git commit --no-verify -m skip'",
      "env -S 'git -C /tmp' push --no-verify",
      "env -u HOME -- FOO=1 git commit -n -m skip",
    ]) {
      assert.equal(await hasProtectionBypassFlag(cmd), true, `hasProtectionBypassFlag: ${cmd}`);
    }

    for (const cmd of [
      "env -C /tmp git status",
      "env -S 'FOO=1 git commit -m \"mentions --no-verify\"'",
      "env -S 'git commit -m ok --' -n",
      `env -S "env -S 'env -S \\"env -S \\\\\\"git push\\\\\\"\\"'"`,
    ]) {
      assert.equal(await isHighImpactBash(cmd), false, `expected safe: ${cmd}`);
      assert.equal(await hasProtectionBypassFlag(cmd), false, `expected no bypass: ${cmd}`);
    }
  });

  nodeIt(
    "consumes leading fd redirects before command heads and keeps attached heads",
    async () => {
      for (const command of [
        "2>/dev/null git push --no-verify",
        "2>&1 gh pr merge 42 --admin",
        "10>/dev/null git push --no-verify",
        "echo ok && 2>/dev/null git push --no-verify",
        "echo ok; 10>/dev/null gh pr merge 42 --admin",
      ]) {
        assert.equal(await isHighImpactBash(command), true, `isHighImpactBash: ${command}`);
        assert.equal(
          await hasProtectionBypassFlag(command),
          true,
          `hasProtectionBypassFlag: ${command}`,
        );
      }
      assert.equal(parseSimpleCommands("2>/dev/null"), undefined);
      assert.deepEqual(parseSimpleCommands("foo>/dev/null"), {
        commands: [["foo"]],
        hasFileOutput: true,
        hasEnvAssignment: false,
      });
      assert.deepEqual(parseSimpleCommands("echo ok && GIT_EXTERNAL_DIFF=/tmp/diff.sh git diff"), {
        commands: [
          ["echo", "ok"],
          ["git", "diff"],
        ],
        hasFileOutput: false,
        hasEnvAssignment: true,
      });
    },
  );

  nodeIt("treats NAME+=VALUE prefixes as env assignments", async () => {
    const push = "PATH+=/opt/bin git push --no-verify";
    assert.equal(await isHighImpactBash(push), true);
    assert.equal(await hasProtectionBypassFlag(push), true);
    const envPush = "env PATH+=:/opt/bin git push --no-verify";
    assert.equal(await isHighImpactBash(envPush), true);
    assert.equal(await hasProtectionBypassFlag(envPush), true);
    const diff = "GIT_CONFIG_PARAMETERS+=core.fsmonitor=sh git diff";
    assert.equal(mutates("bash", { command: diff }), true);
    assert.equal(parseSimpleCommands(diff)?.hasEnvAssignment, true);
  });

  nodeIt("unwraps sudo, timeout, and other command wrappers with option arguments", async () => {
    for (const cmd of [
      "sudo -u root git reset --hard HEAD~1",
      "sudo -Eu root git push --no-verify",
      "sudo -uroot -g wheel -D /repo -p 'pw:' -T 30 -C 3 git push",
      "sudo -R /chroot -U deploy -c staff -h host -r role -t type git push",
      "sudo --user root --chdir /repo FOO=1 -- git branch -D old",
      "timeout 30 git push origin main",
      "timeout -k 5s -s KILL 30s git reset --hard HEAD~1",
      "timeout --kill-after 10 --signal=TERM 60 git push --no-verify",
      "timeout -sKILL -- 30 env -C /tmp git push",
      "command -p -- git push",
      "exec -a fake-git git push origin main",
      "builtin true && nohup -- git push",
      "time git push origin main",
      "/usr/bin/time -o /tmp/t.log -f '%e' git push",
      "nice -n 10 git push origin main",
      "nice -10 git push origin main",
      "xargs -I {} git push origin {}",
      "xargs --replace git push origin {}",
      "xargs -n 1 -P 4 git push",
      "npx -p wrangler wrangler deploy",
      "npx -y -c 'cd app && wrangler deploy'",
      "npx --shell /bin/bash -p wrangler -c 'wrangler deploy'",
      "npx --yes pnpm -r publish",
      "npx --yes wrangler -c wrangler.toml deploy",
      "bunx --bun wrangler deploy",
    ]) {
      assert.equal(await isHighImpactBash(cmd), true, `isHighImpactBash: ${cmd}`);
    }

    for (const cmd of [
      "sudo -u root git commit -n -m skip",
      "sudo -Eu root git push --no-verify",
      "timeout -k 5s -s KILL 30 gh pr merge 42 --admin",
      "timeout --signal=TERM 30 git push --no-verify",
    ]) {
      assert.equal(await hasProtectionBypassFlag(cmd), true, `hasProtectionBypassFlag: ${cmd}`);
    }

    for (const cmd of [
      "command -v git push --no-verify",
      "command -V gh pr merge 42 --admin",
      "sudo -u root git status",
      "timeout -k 5s -s KILL 30 git status",
      "xargs -I {} echo git push {}",
    ]) {
      assert.equal(await isHighImpactBash(cmd), false, `expected safe: ${cmd}`);
      assert.equal(await hasProtectionBypassFlag(cmd), false, `expected no bypass: ${cmd}`);
    }
  });

  nodeIt(
    "walks compound AST constructs, substitutions, and shell heredocs/here-strings",
    async () => {
      for (const cmd of [
        "(cd repo && git push origin main)",
        "{ cd repo; git reset --hard HEAD~1; }",
        "echo ok | git push",
        "if false; then echo 1; elif git push; then echo 2; fi",
        "if false; then echo 1; else gh pr merge 9; fi",
        "while true; do git push; break; done",
        "for b in main; do git push origin $b; done",
        "case $env in prod) wrangler deploy ;; esac",
        "ship() { git push origin main; }",
        "echo $(git push --no-verify)",
        "echo `git push`",
        'OUT="$(git commit -n -m skip)"',
        "cat <(git push origin main)",
        "cat <<EOF\n$(git push)\nEOF",
        "bash <<-'EOF'\n\tgit push --no-verify\n\tEOF",
        "sudo -u root bash -s <<'EOF'\ngit reset --hard HEAD~1\nEOF",
        "bash <<< 'gh pr merge 42 --admin'",
        "eval 'git push --no-verify'",
      ]) {
        assert.equal(await isHighImpactBash(cmd), true, `isHighImpactBash: ${cmd}`);
      }

      for (const cmd of [
        "echo $(git push --no-verify)",
        'OUT="$(git commit -n -m skip)"',
        "bash <<-'EOF'\n\tgit push --no-verify\n\tEOF",
        "bash <<< 'gh pr merge 42 --admin'",
        "eval 'git push --no-verify'",
      ]) {
        assert.equal(await hasProtectionBypassFlag(cmd), true, `hasProtectionBypassFlag: ${cmd}`);
      }

      for (const cmd of [
        "cat <<'EOF'\n$(git push --no-verify)\ngit reset --hard\nEOF",
        "bash deploy.sh <<'EOF'\ngit push --no-verify\nEOF",
        "git reset -- --hard",
        "git clean -- -fd",
        "git branch -- -D",
      ]) {
        assert.equal(await isHighImpactBash(cmd), false, `expected safe: ${cmd}`);
        assert.equal(await hasProtectionBypassFlag(cmd), false, `expected no bypass: ${cmd}`);
      }
    },
  );

  nodeIt("recursively parses nested sh/bash/zsh/dash/ksh -c up to bounded depth", async () => {
    for (const cmd of [
      "sh -c 'git push origin main'",
      "dash -ec 'git push --no-verify'",
      "ksh -c 'git reset --hard HEAD~1'",
      "zsh -lc 'gh pr merge 7 --admin'",
      "bash -o pipefail -c 'git push'",
      "bash --rcfile /tmp/rc -c 'git push'",
      "bash -c -e 'git push'",
      "bash -c -- 'git push'",
      "bash -lc \"sh -c 'git push --no-verify'\"",
      "sudo -u root bash -lc \"sh -c 'gh pr merge 42 --admin'\"",
      "bash -c $'git push\\n'",
    ]) {
      assert.equal(await isHighImpactBash(cmd), true, `isHighImpactBash: ${cmd}`);
    }

    for (const cmd of [
      "dash -ec 'git push --no-verify'",
      "zsh -lc 'gh pr merge 7 --admin'",
      "bash -lc \"sh -c 'git push --no-verify'\"",
      "sudo -u root bash -lc \"sh -c 'gh pr merge 42 --admin'\"",
    ]) {
      assert.equal(await hasProtectionBypassFlag(cmd), true, `hasProtectionBypassFlag: ${cmd}`);
    }

    // Exceeds MAX_SHELL_NESTING (3): stops cleanly instead of recursing unboundedly.
    const deeplyNested = `sh -c "sh -c 'sh -c \\"sh -c \\\\\\"git push\\\\\\"\\"'"`;
    assert.equal(await isHighImpactBash(deeplyNested), false);

    // Non-bypass shell scripts and quoted strings inside -c remain safe.
    assert.equal(
      await isHighImpactBash(`bash -lc 'git commit -m "don'\\''t use --no-verify"'`),
      false,
    );
    assert.equal(
      await hasProtectionBypassFlag(`bash -lc 'git commit -m "don'\\''t use --no-verify"'`),
      false,
    );
  });

  nodeIt("fails closed on unparseable commands and handles leading-operator excerpts", async () => {
    for (const cmd of [
      "git push origin main\nfi",
      "git push origin main\n)",
      "git push origin main\ndone",
      "git push origin main\nesac",
      "git push $((1+",
      "for",
      "case",
      "&& gh pr merge 42 --admin",
    ]) {
      assert.equal(await isHighImpactBash(cmd), true, `expected fail-closed high-impact: ${cmd}`);
    }

    for (const excerpt of [
      "&& gh pr merge 42 --admin",
      "|| git push --no-verify",
      "| git commit -n -m skip",
      "git push --no-verify\nfi",
      "git push --no-verify $((1+",
      "gh pr merge 42 --admin\\\n --squash\nfi",
      "git push --no-verify\\\n origin main\nfi",
      "git commit -\\\nn\nfi",
      "git -C \\\nrepo commit -n\nfi",
      'gh pr merge 42 -b "line1\nline2" --admin\nfi',
      'git commit -m "line1\nline2" --no-verify\nfi',
      "# note \\\ngh pr merge 42 --admin\nfi",
      'gh pr merge 42 -b "don\'t" \\\n--admin\nfi',
      'git commit -m "don\'t" \\\n--no-verify\nfi',
      'gh pr merge 42 -b "line1\nline2" --admin $((1+',
      'FOO=1 git commit -n -m "a;b" && gh pr merge 42 --admin $((1+',
      'git commit -m "" --no-verify $((1+',
      "git push --no-verify ${unclosed",
      "fi\ngit push --no-verify",
      "echo deploy\nGIT_TERMINAL_PROMPT=0 git push --no-verify\nf() done",
      "echo deploy\nbash -c 'git push --no-verify'\nf() done",
      "echo deploy\nif true; then git push --no-verify; fi\nf() done",
      'gh pr merge 42 -b "line1\nline2" --admin\nf() done',
      "GIT_TERMINAL_PROMPT=0 git push --no-verify; f() done",
      "GIT_TERMINAL_PROMPT=0 git push --no-verify ${",
      "bash -lc 'git push --no-verify' ${",
      "eval 'gh pr merge 42 --admin' ${",
      "if true; then GIT_TERMINAL_PROMPT=0 git push --no-verify; done",
      "2>&1 git push --no-verify ${",
      'echo "$(git push --no-verify)" ${',
      "cat <<EOF\n$(git push --no-verify)\nEOF\nf() done",
      // Unparseable commands fail closed, including shell-spliced/escaped bypass flags.
      'git push --no-ver"ify"\nfi',
      'git push --no-""verify\nfi',
      "git push \\--no-verify\nfi",
      'git commit -"n"\nfi',
      'gh pr merge 42 --ad"min"\nfi',
      'git commit -m "clarify --no-verify gating"\nfi',
      'gh pr merge 42 --squash -b "do not use --admin"\nfi',
      "git push origin -- --no-verify $((1+",
      "git push origin main\nfi",
      "echo ((",
    ]) {
      assert.equal(
        await hasProtectionBypassFlag(excerpt),
        true,
        `expected bypass detected: ${excerpt}`,
      );
    }

    for (const nonBypass of [
      "&& gh pr view 42",
      '&& git commit -m "keep --no-verify"',
      'echo "line1\ngit push --no-verify\nline3"',
      "cat <<'EOF'\ngit push --no-verify\nEOF",
      'cat <<"EOF"\n$(git push --no-verify)\nEOF',
      "echo '$(git push --no-verify)'",
      "FOO='git push --no-verify'",
    ]) {
      assert.equal(
        await hasProtectionBypassFlag(nonBypass),
        false,
        `expected non-bypass: ${nonBypass}`,
      );
    }
  });

  nodeIt("gates multi-word publish and deploy subcommand paths", async () => {
    for (const cmd of [
      "wrangler deploy",
      "wrangler pages deploy",
      "wrangler pages --verbose deploy",
      "wrangler versions deploy",
      "yarn publish",
      "yarn npm publish",
      "yarn --cwd app npm publish",
      "npm publish",
      "npm -- publish",
      "npm --loglevel silent publish",
      "pnpm publish",
      "corepack pnpm dlx wrangler deploy",
      "pnx wrangler deploy",
      "pnpm --package wrangler dlx wrangler deploy",
    ]) {
      assert.equal(await isHighImpactBash(cmd), true, `isHighImpactBash: ${cmd}`);
    }
    for (const cmd of ["wrangler pages dev", "yarn npm info", "yarn dlx wrangler dev"]) {
      assert.equal(await isHighImpactBash(cmd), false, `expected safe: ${cmd}`);
    }
  });

  nodeIt("unwraps package runners and process trampolines for both gates", async () => {
    for (const prefix of ["pnpm exec --shell-mode --filter app", "pnpm dlx -c --package foo"]) {
      const publish = `${prefix} "npm publish"`;
      assert.equal(await isHighImpactBash(publish), true, publish);
      assert.equal(await hasProtectionBypassFlag(publish), false, publish);
      const bypass = `${prefix} -C app -- "git push --no-verify"`;
      assert.equal(await hasProtectionBypassFlag(bypass), true, bypass);
    }
    for (const cmd of [
      'pnpm exec -cC /tmp "npm publish"',
      'pnpm exec --shell-mode=true "npm publish"',
      "pnpm exec git push --no-verify",
      "pnpm exec -- git push origin main",
      "pnpm --dir /tmp exec wrangler pages deploy",
      "pnpm dlx wrangler deploy",
      "pnpm dlx --package gh gh pr merge 42 --admin",
      "npm exec --script-shell /bin/sh -- git push --no-verify",
      "npm exec --call='gh pr merge 42 --admin'",
      "npm --omit dev exec --call='git push'",
      "npm x --package gh gh pr merge 42 --admin",
      "npm --loglevel silent x wrangler pages deploy",
      "yarn dlx -p wrangler wrangler versions deploy",
      "yarn exec git push --no-verify",
      "yarn exec -- git push --no-verify",
      "bun x --cwd /tmp git push --no-verify",
      "pnpx --package wrangler wrangler versions deploy",
      "stdbuf -oL git push --no-verify",
      "gtimeout -k 5 30 git reset --hard HEAD~1",
      "flock -w 5 /tmp/lock git push origin main",
      "flock /tmp/lock -c 'git push --no-verify'",
      "flock --command 'gh pr merge 42 --admin' /tmp/lock",
      "flock /tmp/lock git push origin main",
    ]) {
      assert.equal(await isHighImpactBash(cmd), true, `isHighImpactBash: ${cmd}`);
    }
    for (const cmd of [
      'pnpm exec -cC /tmp "git push --no-verify"',
      "pnpm exec -c 'git push --no-verify'",
      "pnpm exec --shell-mode 'git push --no-verify'",
      "npm exec -c 'gh pr merge 42 --admin'",
      "npm --omit dev exec -c 'gh pr merge 42 --admin'",
      "npm x -c 'git push --no-verify'",
      "bun x git push --no-verify",
      "pnpx -c 'gh pr merge 42 --admin'",
      "stdbuf -oL git commit -m skip --no-verify",
      "gtimeout 30 gh pr merge 42 --admin",
      "flock /tmp/lock -c 'git push --no-verify'",
      "flock --command='gh pr merge 42 --admin' /tmp/lock",
    ]) {
      assert.equal(await hasProtectionBypassFlag(cmd), true, `hasProtectionBypassFlag: ${cmd}`);
    }
    for (const cmd of [
      "pnpm exec git status",
      "pnpm dlx wrangler pages dev",
      "npm exec -- node --version",
      "npm --omit dev exec -- node --version",
      "npm x -- node --version",
      "yarn dlx -p node node --version",
      "yarn exec git status",
      "bun x --cwd /tmp node --version",
      "pnpx wrangler pages dev",
      "stdbuf -oL git status",
      "gtimeout 30 git diff HEAD",
      "flock /tmp/lock -c 'git status'",
      "flock /tmp/lock echo 'git push --no-verify'",
    ]) {
      assert.equal(await isHighImpactBash(cmd), false, `expected safe: ${cmd}`);
      assert.equal(await hasProtectionBypassFlag(cmd), false, `expected no bypass: ${cmd}`);
    }
  });

  nodeIt("unwraps npm wrapper flags and pre-subcommand call options", async () => {
    for (const command of [
      "npm --call='git push --no-verify' exec",
      "npm -c 'gh pr merge 42 --admin' exec",
      "npm --omit dev --call='git push --no-verify' exec",
      "npm -C . exec -- git push --no-verify",
      "npm exec -C . -- gh pr merge 42 --admin",
      "npx -C . -- git push --no-verify",
      "npm --allow-scripts foo exec -- gh pr merge 42 --admin",
      "npx --allow-scripts foo -- git push --no-verify",
      "npm -c 'git status' -c 'git push --no-verify' exec",
      "npm -c 'git status' exec -c 'git push --no-verify'",
      "npx -c 'git status' -c 'git push --no-verify'",
      "npm -c='git push --no-verify' exec",
      "npx -c='git push --no-verify'",
      "npx -c --call='git push --no-verify'",
      "npm exec -c -c 'gh pr merge 42 --admin'",
      "npm --call -c 'git push --no-verify' exec",
      "npm -c 'git status' exec -p -c 'git push --no-verify'",
      "npm --call='' exec --package=oxfmt -- git push --no-verify",
      "npm --shell -c 'git push --no-verify' exec",
      "npm --shell - -c 'git push --no-verify' exec",
      "npm --loglevel -c exec --package=gh -- gh pr merge 42 --admin",
      "npx --fetch-retries 0 -c 'git push --no-verify'",
      "npm --call='git status' exec --fetch-retries 0 -c 'git push --no-verify'",
      "npm exec --shell --call='git push --no-verify'",
      "npx --fetch-retries=0 git push --no-verify -- --force",
      "npx --offline git push --no-verify -- --force",
    ]) {
      assert.equal(await isHighImpactBash(command), true, `isHighImpactBash: ${command}`);
      assert.equal(
        await hasProtectionBypassFlag(command),
        true,
        `hasProtectionBypassFlag: ${command}`,
      );
    }
    assert.equal(
      await isHighImpactBash("npm --call=' ' exec --package=wrangler -- wrangler deploy"),
      true,
    );
    for (const command of [
      "npm --call='git status' exec",
      "npx -C . -- node --version",
      "npx --allow-scripts foo -- node --version",
      "npm -c 'git push --no-verify' -c 'git status' exec",
      "npm -c 'git push --no-verify' exec -c 'git status'",
      "npx -c 'git push --no-verify' -c 'git status'",
      "npm -c='git status' exec",
      "npm -c 'git push --no-verify' exec --call='' -- git status",
      "npx --fetch-retries=0 git status -- --short",
      "npx --offline git status -- --short",
      "npm exec --loglevel -- -c 'git push --no-verify'",
      "flock /tmp/lock grep -c 'git push --no-verify' README.md",
    ]) {
      assert.equal(await isHighImpactBash(command), false, `expected safe: ${command}`);
      assert.equal(await hasProtectionBypassFlag(command), false, `expected no bypass: ${command}`);
    }
  });

  nodeIt("distinguishes read-only bash output from parsed file redirects", () => {
    for (const command of [
      'rg "=>" src',
      "git diff HEAD",
      "git status --porcelain",
      "git -C repo diff --stat HEAD",
      "git diff HEAD 2>&1",
      'echo ">"',
      "echo hi >&2",
      "printf 'a > b\\n'",
      "cat file 2>&1",
      "rg --type=ts pattern src",
      "rg pattern -- --pre",
      "rg -n -- --pre README.md",
      "rg --hidden -- --pre src",
      "rg -e '-t' -- --pre",
    ]) {
      assert.equal(mutates("bash", { command }), false, `expected read-only: ${command}`);
    }
    for (const command of [
      "git diff HEAD > /tmp/out",
      "git diff HEAD 2> /tmp/out",
      "git diff HEAD &> /tmp/out",
      "git diff --output /tmp/out HEAD",
      "git diff --output=/tmp/out HEAD",
      "git diff --ext-diff HEAD",
      "git -c core.fsmonitor=sh status",
      "git --config-env=core.fsmonitor=CMD status",
      "GIT_EXTERNAL_DIFF=/tmp/diff.sh git diff",
      "GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.fsmonitor GIT_CONFIG_VALUE_0=/tmp/fsmonitor.sh git status",
      "RIPGREP_CONFIG_PATH=/tmp/rg.conf rg pattern src",
      "rg --pre cat pattern src",
      "rg --pre=cat pattern src",
      "rg -e -- --pre",
      "rg -ne -- --pre",
      "rg -e -- -e ORIGINAL --pre ./pre.sh file.txt",
      "rg --hostname-bin /bin/sh pattern src",
      "rg --hostname-bin=/bin/sh pattern src",
      "echo hi >| /tmp/out",
      "echo hi >& /tmp/out",
      "echo hi > $out",
      "echo hi > /dev/null",
    ]) {
      assert.equal(mutates("bash", { command }), true, `expected mutation: ${command}`);
    }
  });
});
