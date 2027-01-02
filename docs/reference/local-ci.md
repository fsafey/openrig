# Local CI for the personal fork

The `fsafey/openrig` fork uses local CI only. GitHub Actions is disabled at the
repository level; inherited workflow files remain for upstream compatibility.
Main requires an up-to-date PR and the `local-ci` commit status. Branch protection
also applies to administrators, with force-push and deletion disabled. No admin
merge bypass is part of this workflow.

## Sync upstream

Use the main branch for updates. A release tag can point at a separate branch whose version changes land on main later under new commit IDs. Merging that branch makes Git try to reconcile the same release twice.

In a fresh sibling worktree on a `codex/` branch based on the fetched `origin/main`, run

```sh
git fetch --no-tags upstream main
target=$(git rev-parse upstream/main)
node scripts/fork-sync.mjs preview --target "$target"
```

The preview compares commits without changing your checkout. It lists conflicting paths separately from files that changed on both sides and merged cleanly. Review both lists. Exit 1 flags decisions to make, and exit 2 means the check failed to run.

Once the history and target are clear, merge the reviewed commit.

```sh
git merge --no-ff --no-commit "$target"
# Resolve conflicts and stage the resolutions before verifying.
printf '%s\n' "$target" > scripts/fork-upstream.txt
git add scripts/fork-upstream.txt
node scripts/fork-sync.mjs verify --target "$target"
git diff --cached --check "$target"
```

Keep release notes, version pins, lockfiles and plugin manifests identical to upstream. Put fork instructions in this directory and new regression cases in separate test files where possible. Check each remaining local change against the upstream behavior and drop it when upstream covers the same case. The only accepted release-file edit is the local CI command in the root package. Inspect any change to that edit before updating its recorded patch ID in `scripts/fork-sync.mjs`.

Commit the merge and run the gate. Its first check verifies that the pinned commit belongs to both the candidate and the locally fetched `upstream/main`. A later fetch can advance main without invalidating that pin. Keep the merge commit when merging the PR. After merging, run the same verification on the fork’s updated main branch.

## Run the gate

Use a clean sibling worktree, macOS, Node 22 or 24, tmux and a running local Docker
engine. Installations and provider credentials are not used. The runner installs
its own worktree dependencies with `npm ci`; never share `node_modules`.
The release-surface tests require upstream release tags. Fetch them once if
absent: `git fetch --no-tags upstream tag v0.3.1 tag v0.3.2` (the configured
upstream is `https://github.com/mvschwarz/openrig`). Missing tags fail CI.
For the foundation machine, an existing Colima default profile supplies Docker:

```sh
export PATH="/opt/homebrew/opt/node@22/bin:$PATH"
colima start default                 # only if this profile is stopped
unset DOCKER_CONTEXT
export DOCKER_HOST="unix://$HOME/.colima/default/docker.sock"
npm run ci:local
```

The runner does not start or stop the VM. If you start an otherwise unused
profile for this run, stop it afterwards and restore your previous Docker
context. Never stop a shared engine or remove unrelated containers/images.

The gate requires a clean committed HEAD and performs these stages without skips:

1. Fork ancestry and release-file drift check, then worktree-local dependency installation and dependency-root validation.
2. Full workspace build and typecheck.
3. Repository checks and daemon, CLI, TUI, UI, work-rules and Studio package suites.
4. Dry-run package inventories for CLI, daemon and TUI, without lifecycle scripts.
5. Clean installed-package Linux scenarios on the explicitly selected local
   Docker socket: healthy/lost-baton/healthy for fixture and library cases,
   plus addressed transcript and capture scenarios.
6. Run both Studio browser test files with the installed testbed's Node 22 and a digest-pinned Playwright Chromium image. The macOS sandbox stops Chrome's child processes, so the Mac Studio run explicitly defers these tests to this required Linux stage. Docker pulls the public image if absent. The browser container has no network or host mounts, a read-only root filesystem and no Linux capabilities. It receives only the testbed Node binary and committed Studio files.

The six package suites use the existing macOS network sandbox and process-observation probe,
with scratch HOME and temporary sockets and no inherited provider configuration.
For this Apple Silicon macOS host, an unchanged relocated system `ps` was killed
even outside the sandbox. The runner verifies the scratch copy against `/bin/ps`,
removes its setuid mode, ad-hoc signs only that copy without preserving privileged
entitlements, and verifies the new signature. The probe records original and
transformed hashes and admits it only after real self/child process observation
and the existing network-confinement checks pass. It does not modify `/bin/ps` or
machine security settings. These are test fixture homes, not alternate authenticated provider homes.
The installed scenarios retain their nonroot, network-none, resource-limited
containers without host mounts or credentials. Build/dependency downloads and repository packaging/install checks need
network access, matching the inherited workflow; provider-backed agents are not run. This confines trusted tests,
not malicious repository code: host tests still have ordinary filesystem access
and localhost TCP is allowed.

## Resume after a bounded failure

Keep completed results when resuming, with their original commit and logs. Run
the failed test after its focused fix, then continue the unrun suites. Record a
separate resumed-qualification receipt containing the original and final commits,
the exact intervening diff, every carried-forward result, replacement test result,
and remaining stage result. Recheck changed documentation and dependency ownership.
Only reuse evidence whose tested code, dependencies and setup remain applicable;
changes to product code or build inputs require their affected checks again.
Do not rewrite an earlier failed receipt as a passing full run. Publish the final
status as resumed qualification, with the composition explained in the PR. The
full-run command below remains available for a new candidate without prior evidence.

## Evidence and merge

The existing machine-wide gate lock serializes runs before any scratch, dependency
or evidence mutation and stays held through the final receipt. A contending run
fails without overwriting the active run.

A run writes `dist/local-ci/<commit>/receipt.json` and per-stage logs. Installed
scenario evidence remains under `dist/pr-scenarios/`. Preserve those ignored
outputs outside a worktree before its normal post-merge cleanup if needed.
Receipts begin FAIL, replace older results, and become PASS only after all stages
succeed and HEAD, tree, worktree cleanliness and dependency ownership still match.
A nonzero exit, missing stage, changed candidate or failed final check cannot pass.
This is local evidence; a GitHub status publishes its result, not hosted execution.

As the authorized operator, publish pending before a run. After a failed run,
publish failure. Publish success only for the exact candidate whose full gate
returned zero and whose receipt says PASS. For this fork:

```sh
ci_sha="$(git rev-parse HEAD)"
gh api --method POST "repos/fsafey/openrig/statuses/$ci_sha" \
  -f context=local-ci -f state=pending -f description='Local CI running'
if npm run ci:local; then ci_result=success; else ci_result=failure; fi
test "$ci_sha" = "$(git rev-parse HEAD)" || exit 1
gh api --method POST "repos/fsafey/openrig/statuses/$ci_sha" \
  -f context=local-ci -f state="$ci_result" \
  -f description="Local macOS and installed Linux CI: $ci_result"
test "$ci_result" = success || exit 1
gh pr merge <pr-number> --squash --match-head-commit "$ci_sha"
```

For a PR that merges an upstream release into the fork, use `--merge` instead of
`--squash`. A squash keeps the files but leaves the upstream commits outside
`main`'s ancestry, so the next sync would re-merge history already integrated.

The status is an attributed report by a trusted repository writer, not an
independent CI attestation. Do not upload private logs or native provider state.
Read suite counts/skips and installed-scenario records before publishing success.
Normal branch protection remains the merge authority.

`npm run gate` remains the existing narrower lint/test runner; it is not the
fork's full local CI entry point. Hosted Linux build/typecheck/repo scheduling is
replaced by macOS execution of those checks, while installed Linux behavior is
still exercised in the container. Neither route qualifies real model behavior;
the [foundation runtime evidence](foundation/evidence.md) covers that separately.
