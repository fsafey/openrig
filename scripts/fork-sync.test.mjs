import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { format, inspect } from "./fork-sync.mjs";

const script = resolve("scripts/fork-sync.mjs");
const env = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_"))),
  GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid" };

/** A repo on `main` (the fork) with a local `upstream/main` branch, both starting at one base commit. */
function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), "fork-sync-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (args, status = 0) => {
    const r = spawnSync("git", args, { cwd, env, encoding: "utf8" });
    assert.equal(r.status, status, `git ${args.join(" ")}: ${r.stdout}${r.stderr}`);
    return r.stdout.trim();
  };
  const write = (files) => {
    for (const [path, body] of Object.entries(files)) {
      mkdirSync(dirname(join(cwd, path)), { recursive: true });
      writeFileSync(join(cwd, path), body);
    }
    git(["add", "-A"]);
  };
  const commit = (branch, files) => {
    git(["checkout", "-q", branch]);
    write(files);
    git(["commit", "-qm", "change"]);
    return git(["rev-parse", "HEAD"]);
  };
  git(["init", "-q", "-b", "main"]);
  const lines = (edits = {}) => Array.from({ length: 20 }, (_, i) => edits[i] ?? `line ${i}`).join("\n") + "\n";
  write({ "src.txt": lines(), "both.txt": lines(), "CHANGELOG.md": lines(), "package.json": lines() });
  git(["commit", "-qm", "base"]);
  git(["branch", "upstream/main"]);
  const cli = (...args) => spawnSync(process.execPath, [script, ...args], { cwd, env, encoding: "utf8" });
  return { cwd, git, write, commit, lines, cli, look: (options) => inspect({ cwd, accepted: {}, ...options }) };
}
const blocked = (report, pattern) => {
  assert.equal(report.ok, false);
  assert.ok(report.blockers.some((b) => pattern.test(b)), JSON.stringify(report.blockers));
};

test("preview separates real conflicts from overlaps that merge as text, and changes nothing", (t) => {
  const f = fixture(t);
  f.commit("upstream/main", { "src.txt": f.lines({ 3: "upstream" }), "both.txt": f.lines({ 1: "upstream" }), "up only é.txt": "u\n", "same.txt": "same\n" });
  f.commit("main", { "src.txt": f.lines({ 3: "fork" }), "both.txt": f.lines({ 18: "fork" }), "fork-only.txt": "f\n", "same.txt": "same\n" });
  writeFileSync(join(f.cwd, "both.txt"), "unsaved local work\n");
  const state = () => [f.git(["for-each-ref"]), f.git(["status", "--porcelain=v2", "--branch"]),
    readFileSync(join(f.cwd, ".git/index")).toString("hex"), readFileSync(join(f.cwd, "both.txt"), "utf8")];
  const before = state();
  const r = f.look();
  assert.deepEqual(state(), before);
  assert.deepEqual(r.conflicts, [{ path: "src.txt", type: "contents" }]);
  assert.deepEqual(r.overlaps, ["both.txt"]);
  assert.deepEqual([r.ahead, r.behind, r.forkChanged, r.blockers, r.ok], [1, 1, 4, [], false]);
  assert.match(format(r), /src\.txt {2}\[contents\][\s\S]*NEEDS ATTENTION/);
});

test("preview reports modify/delete and add/add conflicts, including unusual file names", (t) => {
  const f = fixture(t);
  f.commit("upstream/main", { "src.txt": f.lines({ 3: "upstream" }), "new é\n.txt": "up\n" });
  f.git(["checkout", "-q", "main"]);
  f.git(["rm", "-q", "src.txt"]);
  f.commit("main", { "new é\n.txt": "fork\n" });
  const types = Object.fromEntries(f.look().conflicts.map(({ path, type }) => [path, type]));
  assert.deepEqual(Object.keys(types).sort(), ["new é\n.txt", "src.txt"]);
  assert.equal(types["src.txt"], "modify/delete");
});

test("a clean preview passes, from a subdirectory too", (t) => {
  const f = fixture(t);
  f.commit("upstream/main", { "src.txt": f.lines({ 3: "upstream" }) });
  f.commit("main", { "sub/fork.txt": "f\n" });
  const r = f.look({ cwd: join(f.cwd, "sub") });
  assert.deepEqual([r.ok, r.conflicts, r.overlaps, r.drift], [true, [], [], []]);
});

test("release-file drift is new until its exact edit is accepted, and the id survives upstream edits elsewhere", (t) => {
  const f = fixture(t);
  f.commit("main", { "package.json": f.lines({ 15: "fork script" }), "CHANGELOG.md": f.lines({ 2: "release notes" }) });
  const first = f.look();
  assert.deepEqual(first.drift.map((d) => [d.path, d.intentional]), [["CHANGELOG.md", false], ["package.json", false]]);
  const accepted = { "package.json": { id: first.drift[1].id, reason: "local script" } };
  f.commit("upstream/main", { "package.json": f.lines({ 0: "version 2\nadded above" }) });
  f.git(["checkout", "-q", "main"]);
  f.git(["merge", "-q", "--no-edit", "upstream/main"]);
  const merged = f.look({ mode: "verify", accepted });
  assert.deepEqual(merged.drift.map((d) => [d.path, d.intentional]), [["CHANGELOG.md", false], ["package.json", true]]);
  assert.equal(merged.ok, false);
  f.commit("main", { "CHANGELOG.md": f.lines() });
  assert.equal(f.look({ mode: "verify", accepted }).ok, true);
  f.commit("main", { "package.json": f.lines({ 0: "version 2\nadded above", 15: "different fork script" }) });
  const changed = f.look({ mode: "verify", accepted });
  assert.deepEqual([changed.ok, changed.drift[0].intentional, changed.drift[0].acceptedId], [false, false, accepted["package.json"].id]);
});

test("a release branch is refused as a merge target when main only carries a copy of it", (t) => {
  const f = fixture(t);
  f.git(["branch", "release", "upstream/main"]);
  const release = f.commit("release", { "CHANGELOG.md": f.lines({ 2: "notes" }) });
  f.git(["tag", "v1"]);
  f.commit("upstream/main", { "CHANGELOG.md": f.lines({ 2: "notes, carried to main" }) });
  f.commit("main", { "fork.txt": "f\n" });
  blocked(f.look({ target: "v1" }), /v1 is not on upstream\/main/);
  f.git(["merge", "-q", "--no-edit", release]);
  assert.deepEqual(f.look().conflicts.map((c) => c.path), ["CHANGELOG.md"], "merging it is what makes the next sync conflict");
});

test("verify follows one merge from unresolved, through leftover markers, to staged and committed", (t) => {
  const f = fixture(t);
  f.commit("upstream/main", { "src.txt": f.lines({ 3: "upstream" }) });
  f.commit("main", { "src.txt": f.lines({ 3: "fork" }) });
  f.git(["merge", "upstream/main"], 1);
  blocked(f.look({ mode: "verify" }), /unresolved conflicts in the index: src\.txt$/);
  blocked(f.look(), /unresolved conflicts/);
  f.git(["add", "src.txt"]);
  blocked(f.look({ mode: "verify" }), /conflict markers left in the candidate: src\.txt:/);
  f.write({ "src.txt": f.lines({ 3: "both" }) });
  const index = readFileSync(join(f.cwd, ".git/index"));
  const staged = f.look({ mode: "verify" });
  assert.deepEqual([staged.ok, staged.staged, staged.targetRef], [true, true, f.git(["rev-parse", "upstream/main"])]);
  assert.deepEqual(readFileSync(join(f.cwd, ".git/index")), index);
  f.git(["commit", "-qm", "merge"]);
  assert.equal(f.look({ mode: "verify" }).ok, true);
  f.write({ "package.json": f.lines({ 15: "fork script" }) });
  assert.deepEqual(f.look({ mode: "verify" }).drift.map((d) => d.path), ["package.json"], "a staged follow-up is checked before it is committed");
});

test("verify refuses a squashed sync, whose files match but whose ancestry is lost", (t) => {
  const f = fixture(t);
  f.commit("upstream/main", { "src.txt": f.lines({ 3: "upstream" }) });
  f.git(["checkout", "-q", "main"]);
  f.git(["merge", "-q", "--squash", "upstream/main"]);
  f.git(["commit", "-qm", "squashed sync"]);
  blocked(f.look({ mode: "verify" }), /not in this candidate's history/);
});

test("unrelated, criss-cross and shallow histories are refused", (t) => {
  const f = fixture(t);
  f.git(["checkout", "-q", "--orphan", "unrelated"]);
  f.git(["commit", "-qm", "other root"]);
  blocked(f.look({ fork: "unrelated" }), /no common history/);
  const up = f.commit("upstream/main", { "u.txt": "u\n" });
  const fork = f.commit("main", { "f.txt": "f\n" });
  f.git(["merge", "-q", "--no-edit", up]);
  f.git(["checkout", "-q", "upstream/main"]);
  f.git(["merge", "-q", "--no-edit", fork]);
  f.commit("upstream/main", { "u.txt": "u2\n" });
  blocked(f.look({ fork: "main" }), /2 common bases/);
  writeFileSync(join(f.cwd, ".git/shallow"), `${fork}\n`);
  blocked(f.look({ fork: "main" }), /shallow clone/);
});

test("a merge attribute that picks a side is refused instead of previewed as clean", (t) => {
  const f = fixture(t);
  f.commit("upstream/main", { "src.txt": f.lines({ 3: "upstream" }) });
  f.commit("main", { "src.txt": f.lines({ 3: "fork" }), ".gitattributes": "src.txt merge=union\n" });
  blocked(f.look(), /custom merge attribute .*: src\.txt$/);
});

test("CLI: 0 for clean, 1 for attention, 2 when the check can't run", (t) => {
  const f = fixture(t);
  assert.equal(f.cli().status, 0);
  f.commit("upstream/main", { "src.txt": f.lines({ 3: "upstream" }) });
  f.commit("main", { "src.txt": f.lines({ 3: "fork" }) });
  const json = f.cli("preview", "--json");
  assert.equal(json.status, 1, json.stderr);
  assert.equal(JSON.parse(json.stdout).conflicts[0].path, "src.txt");
  for (const args of [["--target", "missing"], ["merge"], ["verify", "--fork", "main"], ["--force"]]) {
    const r = f.cli(...args);
    assert.deepEqual([r.status, r.stdout], [2, ""], args.join(" "));
    assert.match(r.stderr, /^fork-sync: /);
  }
});
