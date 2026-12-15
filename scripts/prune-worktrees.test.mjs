import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test as nodeTest } from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("./prune-worktrees.sh", import.meta.url));
const test = process.platform === "win32" ? nodeTest.skip : nodeTest;

// Use real Git worktrees and a local origin. Only GitHub and process discovery
// are simulated. Keep the fixture independent of the caller's Git environment.
function fixture(t) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "rig prune ")));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const repo = join(home, "main");
  const wt = join(home, ".codex/worktrees/worker/repo");
  mkdirSync(repo);
  const env = { HOME: home, TMPDIR: home, PATH: home + ":" + process.env.PATH, GIT_CONFIG_NOSYSTEM: "1" };
  const run = (cmd, ...args) => execFileSync(cmd, args, {
    cwd: repo, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
  }).trim();
  const git = (...args) => run("git", ...args);
  const worker = (...args) => git("-C", wt, ...args);
  const scan = (...args) => run("bash", script, ...args);
  const apply = () => scan("--include-runtime", "--apply");
  const stub = (name, body) => writeFileSync(join(home, name), "#!/bin/sh\n" + body + "\n", { mode: 0o755 });
  stub("lsof", 'echo "n$PWD"');
  git("init", "-b", "main");
  git("config", "user.name", "Fixture");
  git("config", "user.email", "fixture@example.org");
  git("remote", "add", "origin", ".");
  writeFileSync(join(repo, "old name"), "base\n");
  git("add", ".");
  git("commit", "-m", "base");
  stub("gh", "echo other " + git("rev-parse", "HEAD"));
  git("worktree", "add", "-b", "codex/worker", wt);
  worker("mv", "old name", "new [file]");
  worker("commit", "-m", "rename");
  // Force different commit IDs even when both commits have the same timestamp.
  git("commit", "--allow-empty", "-m", "unrelated");
  git("cherry-pick", "codex/worker");
  return { git, worker, repo, wt, scan, apply, stub };
}

test("only opt-in runtime cleanup prunes a fully picked series and preserves the original tip", (t) => {
  const { git, worker, wt, scan, apply } = fixture(t);
  writeFileSync(join(wt, "new [file]"), "second\n");
  worker("commit", "-am", "edit");
  const tip = worker("rev-parse", "HEAD");
  git("cherry-pick", tip);
  const saved = "refs/pruned-cherry-picks/" + tip;
  assert.match(scan(), /keep .*runtime-owned/);
  assert.match(scan("--include-runtime"), /prune .*verified cherry-pick/);
  assert.equal(git("for-each-ref", saved), "");
  assert.ok(existsSync(wt));
  assert.match(apply(), /removed .*codex\/worker/);
  assert.equal(existsSync(wt), false);
  assert.equal(git("branch", "--list", "codex/worker"), "");
  assert.equal(git("rev-parse", saved), tip);
});

test("keeps a partial pick even when later local changes cancel out", (t) => {
  const { worker, wt, apply } = fixture(t);
  writeFileSync(join(wt, "new [file]"), "private\n");
  worker("commit", "-am", "unfinished");
  worker("revert", "--no-edit", "HEAD");
  assert.match(apply(), /keep .*unmerged commits/);
  assert.ok(existsSync(wt));
});

test("keeps a pick reverted on main even though Git still matches the patch", (t) => {
  const { git, wt, apply } = fixture(t);
  git("revert", "--no-edit", "HEAD");
  assert.match(git("cherry", "main", "codex/worker"), /^- /);
  assert.match(apply(), /keep .*unmerged commits/);
  assert.ok(existsSync(wt));
});

test("checks the old side of a rename against current main", (t) => {
  const { git, repo, apply } = fixture(t);
  writeFileSync(join(repo, "old name"), "restored\n");
  git("add", ".");
  git("commit", "-m", "restore old path");
  assert.match(apply(), /keep .*unmerged commits/);
});

test("keeps whitespace differences even when Git considers the patches equivalent", (t) => {
  const { git, worker, repo, wt, apply } = fixture(t);
  writeFileSync(join(wt, "new [file]"), "a b\n");
  worker("commit", "-am", "worker edit");
  writeFileSync(join(repo, "new [file]"), "ab\n");
  git("commit", "-am", "main edit");
  assert.doesNotMatch(git("cherry", "main", "codex/worker"), /^\+/m);
  assert.match(apply(), /keep .*unmerged commits/);
});

test("keeps a merge omitted by git cherry", (t) => {
  const { worker, apply } = fixture(t);
  worker("merge", "--no-ff", "main~1", "-m", "merge");
  assert.match(apply(), /keep .*unmerged commits/);
});

test("keeps an empty commit even when both histories contain one", (t) => {
  const { worker, apply } = fixture(t);
  worker("commit", "--allow-empty", "-m", "metadata");
  assert.match(apply(), /keep .*unmerged commits/);
});

test("keeps the checkout if the recovery ref cannot be created", (t) => {
  const { git, wt, apply } = fixture(t);
  git("update-ref", "refs/pruned-cherry-picks", "HEAD");
  assert.match(apply(), /skipped .*original tip could not be saved/);
  assert.ok(existsSync(wt));
});

test("the original merged PR rule still takes priority", (t) => {
  const { git, wt, apply, stub } = fixture(t);
  stub("gh", "echo codex/worker " + git("rev-parse", "codex/worker"));
  assert.match(apply(), /prune .*merged PR/);
  assert.equal(existsSync(wt), false);
  assert.equal(git("for-each-ref", "refs/pruned-cherry-picks"), "");
});

test("respects locks, local edits and a process entering after the scan", (t) => {
  const { git, wt, apply, stub } = fixture(t);
  git("worktree", "lock", wt);
  assert.match(apply(), /keep .*locked/);
  git("worktree", "unlock", wt);
  writeFileSync(join(wt, "notes"), "local");
  assert.match(apply(), /keep .*uncommitted changes/);
  rmSync(join(wt, "notes"));
  stub("lsof", 'echo "n$PWD"\nif [ -f "$HOME/scanned" ]; then echo "n$HOME/.codex/worktrees/worker/repo"; fi\ntouch "$HOME/scanned"');
  assert.match(apply(), /skipped .*changed since the scan/);
  assert.ok(existsSync(wt));
});
