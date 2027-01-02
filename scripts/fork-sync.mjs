#!/usr/bin/env node
// Local preflight for merging upstream into this fork. It never fetches, merges, resolves a
// conflict or writes refs, the index or the worktree (git merge-tree adds only unreachable objects).
//
//   node scripts/fork-sync.mjs preview [--target <ref>] [--fork <ref>]   before the merge
//   node scripts/fork-sync.mjs verify  [--target <ref>]                  the index, during or after it
//
// Options: --mainline <ref> (default upstream/main), --json.
// Exit: 0 nothing needs attention, 1 something does, 2 the check itself could not run.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

/** Files upstream rewrites at each release. The fork takes upstream's text; any delta here conflicts at the next one. */
export const RELEASE_FILES = [
  "CHANGELOG.md", "README.md", "ROADMAP.md",
  "docs/reference/getting-started.md", "docs/reference/quickstart.md", "docs/reference/whats-new.md",
  "package.json", "package-lock.json", "packages/*/package.json", "packages/acp/registry/agent.json",
  "packages/daemon/assets/plugins/**/plugin.json",
  "scripts/fixtures/packaged-plugins-last-release.json", "scripts/studio-release-inputs.json",
];

/** Intentional fork edits to those files: path -> the delta id this script prints, and why. The id covers the changed
 *  lines only, so it survives upstream edits elsewhere in the file and stops matching when the fork's own edit changes. */
export const ACCEPTED = {
  "package.json": { id: "60b1f86004ca253a0169f72f8e91d8c048aa8e72", reason: "ci:local script (local CI replaces Actions in this fork)" },
};

const ENV = {
  GIT_NO_LAZY_FETCH: "1", // a partial clone must fail here, not reach the network
  GIT_NO_REPLACE_OBJECTS: "1", // judge real ancestry
  GIT_OPTIONAL_LOCKS: "0", // never refresh the index
  LC_ALL: "C",
};

function repo(cwd) {
  const run = (args, { ok = [0], input } = {}) => {
    const r = spawnSync("git", args, { cwd, input, encoding: "utf8", env: { ...process.env, ...ENV }, maxBuffer: 512 * 1024 * 1024 });
    if (r.error || !ok.includes(r.status)) {
      throw new Error(`git ${args.join(" ")} failed (${r.error?.message ?? r.signal ?? `exit ${r.status}`}): ${(r.stderr ?? "").trim()}`);
    }
    return r;
  };
  const text = (...args) => run(args).stdout.trim();
  const list = (args, options) => run(args, options).stdout.split("\0").filter(Boolean);
  // `to` null means the index.
  const delta = (from, to, flags, paths = [], options) =>
    run([...(to ? ["diff-tree", "-r"] : ["diff-index", "--cached"]), "--no-renames", ...flags, from, ...(to ? [to] : []), "--", ...paths], options);
  return {
    run, text, list, delta,
    commit: (ref) => text("rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`),
    isAncestor: (a, b) => run(["merge-base", "--is-ancestor", a, b], { ok: [0, 1] }).status === 0,
    changed: (from, to, paths) => delta(from, to, ["--name-only", "-z"], paths).stdout.split("\0").filter(Boolean),
  };
}

/** `git merge-tree -z --name-only --messages`: tree, conflicted paths, an empty field, then
 *  <path count> <paths...> <type> <message> per message. Exit 1 is a conflict; anything above is an error. */
function mergeTree(git, fork, target) {
  const r = git.run(["merge-tree", "--write-tree", "-z", "--name-only", "--messages", fork, target], { ok: [0, 1] });
  const fields = r.stdout.split("\0");
  if (!/^[0-9a-f]{40,64}$/.test(fields[0])) throw new Error(`git merge-tree printed no tree: ${r.stderr.trim()}`);
  const end = fields.indexOf("", 1);
  const conflicts = new Map(fields.slice(1, end < 0 ? undefined : end).map((path) => [path, new Set()]));
  for (let i = end + 1; end >= 0 && /^\d+$/.test(fields[i] ?? "");) {
    const count = Number(fields[i]);
    const paths = fields.slice(i + 1, i + 1 + count);
    const type = fields[i + 1 + count];
    if (type.startsWith("CONFLICT")) {
      for (const path of paths) if (conflicts.has(path)) conflicts.get(path).add(type.replace(/^CONFLICT \((.*)\)$/, "$1"));
    }
    i += count + 3;
  }
  if ((r.status === 1) !== (conflicts.size > 0)) throw new Error(`git merge-tree exit ${r.status} disagrees with its ${conflicts.size} conflicted paths`);
  return [...conflicts].map(([path, types]) => ({ path, type: [...types].join(", ") || "conflict" }));
}

/** Fork edits to release files between two trees, each matched against ACCEPTED by its changed lines. */
function releaseDrift(git, from, to, accepted) {
  return git.changed(from, to, RELEASE_FILES.map((glob) => `:(glob)${glob}`)).map((path) => {
    const patch = git.delta(from, to, ["-p", "-U0", "--full-index", "--no-ext-diff", "--no-textconv", "--no-color",
      "--diff-algorithm=myers", "--no-indent-heuristic"], [`:(literal)${path}`]).stdout;
    const id = git.run(["patch-id", "--verbatim"], { input: patch }).stdout.split(" ")[0] || "no-text-change";
    const entry = Object.hasOwn(accepted, path) ? accepted[path] : undefined;
    return { path, id, intentional: entry?.id === id, ...(entry ? { reason: entry.reason, acceptedId: entry.id } : {}) };
  });
}

export function inspect({ cwd = process.cwd(), mode = "preview", target, fork = "HEAD", mainline = "upstream/main", accepted = ACCEPTED } = {}) {
  const git = repo(repo(cwd).text("rev-parse", "--show-toplevel"));
  const blockers = [];
  const mergeHeadFile = git.text("rev-parse", "--path-format=absolute", "--git-path", "MERGE_HEAD");
  const merging = existsSync(mergeHeadFile) ? readFileSync(mergeHeadFile, "utf8").trim().split(/\s+/) : [];
  const verify = mode === "verify";
  const targetRef = target ?? (verify && merging.length === 1 ? merging[0] : mainline);
  const targetSha = git.commit(targetRef);
  const forkSha = git.commit(verify ? "HEAD" : fork);
  const staged = verify && merging.length > 0;
  const report = { mode, staged, merging: merging.length > 0, fork: forkSha, target: targetSha, targetRef,
    targetDate: git.text("show", "-s", "--format=%cs", targetSha), blockers, conflicts: [], overlaps: [], drift: [] };

  const unresolved = [...new Set(git.list(["ls-files", "-u", "-z"]).map((line) => line.slice(line.indexOf("\t") + 1)))];
  if (unresolved.length) blockers.push(`unresolved conflicts in the index: ${unresolved.join(", ")}`);
  if (git.text("rev-parse", "--is-shallow-repository") === "true") blockers.push("shallow clone: the common base can't be trusted");
  if (!git.isAncestor(targetSha, git.commit(mainline))) {
    blockers.push(`${targetRef} is not on ${mainline}: a release branch or tag holds commits upstream later re-applies to main as new ones, and merging it makes the next sync conflict`);
  }

  if (verify) {
    if (!merging.includes(targetSha) && !git.isAncestor(targetSha, forkSha)) {
      blockers.push(`${targetRef} is not in this candidate's history: a squash or copied tree loses ancestry, so merge it with a merge commit`);
    }
    const to = null; // the index: a merge being staged, a follow-up edit, or exactly HEAD in a clean checkout
    const markers = git.delta(targetSha, to, ["--check"], [], { ok: [0, 2] }).stdout.split("\n").filter((line) => /: leftover conflict marker\.?$/.test(line));
    if (markers.length) blockers.push(`conflict markers left in the candidate: ${markers.map((line) => line.replace(/: leftover.*$/, "")).join(", ")}`);
    report.drift = releaseDrift(git, targetSha, to, accepted);
  } else {
    const bases = git.run(["merge-base", "--all", forkSha, targetSha], { ok: [0, 1] }).stdout.split("\n").filter(Boolean);
    if (bases.length !== 1) {
      blockers.push(bases.length ? `${bases.length} common bases (criss-cross history): compare by hand, one base is needed here` : "no common history with the target");
    } else {
      const [base] = bases;
      const [ahead, behind] = git.text("rev-list", "--left-right", "--count", `${forkSha}...${targetSha}`).split(/\s+/).map(Number);
      const forkChanged = git.changed(base, forkSha);
      const upstreamChanged = new Set(git.changed(base, targetSha));
      const differs = new Set(git.changed(forkSha, targetSha));
      const both = forkChanged.filter((path) => upstreamChanged.has(path) && differs.has(path));
      Object.assign(report, { base, ahead, behind, forkChanged: forkChanged.length });
      // A merge driver can take one side silently (merge=ours, merge=union), which would hide a conflict from this preview.
      const attributes = both.length ? git.list(["check-attr", "-z", "--stdin", "merge"], { input: both.join("\0") + "\0" }) : [];
      const driven = both.filter((_, i) => !["unspecified", "set", "unset", "text", "binary"].includes(attributes[i * 3 + 2]));
      if (driven.length) blockers.push(`a custom merge attribute may hide conflicts, merge not previewed: ${driven.join(", ")}`);
      else report.conflicts = mergeTree(git, forkSha, targetSha);
      const conflicted = new Set(report.conflicts.map(({ path }) => path));
      report.overlaps = both.filter((path) => !conflicted.has(path));
      report.drift = releaseDrift(git, base, forkSha, accepted);
    }
  }
  report.ok = !blockers.length && !report.conflicts.length && report.drift.every(({ intentional }) => intentional);
  return report;
}

export function format(r) {
  const short = (sha) => sha.slice(0, 12);
  const lines = [`${r.mode}: ${r.staged ? "staged merge on " : ""}fork ${short(r.fork)}, upstream ${short(r.target)} (${r.targetRef}, ${r.targetDate}, as last fetched)`];
  if (r.base) lines.push(`Base ${short(r.base)}: fork +${r.ahead} commits / ${r.forkChanged} files, upstream +${r.behind} commits`);
  if (r.mode === "preview" && r.merging) lines.push("A merge is in progress; this previews the fork commit, not the staged result. Use verify for that.");
  const section = (title, rows) => { if (rows.length) lines.push("", `${title} (${rows.length})`, ...rows.map((row) => `  ${row}`)); };
  section("BLOCKED", r.blockers);
  section("Conflicts to resolve by hand", r.conflicts.map(({ path, type }) => `${path}  [${type}]`));
  section("Changed on both sides, merges as text: review the meaning", r.overlaps);
  section("New drift in upstream's release files: take upstream's text, or record the id in ACCEPTED",
    r.drift.filter((d) => !d.intentional).map((d) => `${d.path}  ${d.id}${d.acceptedId ? `  (accepted edit was ${d.acceptedId})` : ""}`));
  section("Intentional release-file edits", r.drift.filter((d) => d.intentional).map((d) => `${d.path}  ${d.reason}`));
  lines.push("", r.ok ? "OK" : "NEEDS ATTENTION");
  return lines.join("\n");
}

function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    target: { type: "string" }, fork: { type: "string" }, mainline: { type: "string" }, json: { type: "boolean" } } });
  const [mode = "preview", ...rest] = positionals;
  if (!["preview", "verify"].includes(mode) || rest.length) throw new Error("usage: fork-sync.mjs [preview|verify] [--target <ref>] [--fork <ref>] [--mainline <ref>] [--json]");
  if (mode === "verify" && values.fork) throw new Error("verify checks the current checkout; --fork is for preview");
  const { json, ...options } = values;
  const report = inspect({ mode, ...options });
  console.log(json ? JSON.stringify(report, null, 2) : format(report));
  process.exitCode = report.ok ? 0 : 1;
}

if (process.argv[1] && realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url))) {
  try { main(); } catch (error) { console.error(`fork-sync: ${error.message}`); process.exitCode = 2; }
}
