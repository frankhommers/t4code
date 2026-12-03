---
name: t4-upstream-sync
description: High-speed, lock-safe workflow for syncing upstream/main commits into T4 Code (~25-35 min even for 200+ commits), running split-responsibility dual cross-model blind reviews (Opus 5.5 + GPT-6.2-Astra), landing on main, and handing off to T4 Code｜发布管理员. Use whenever asked to sync, merge, or port upstream commits into T4 Code.
---

# T4 Upstream Sync Playbook

Target wall-clock budget: **25–35 minutes** for large syncs (150–250 commits) and **10–15 minutes** for daily syncs (30–80 commits), with **zero regressions** to all locked T4 customizations in `T4_CUSTOMIZATIONS.md`.

## Phase 1 — Isolated Worktree & One-Command Prep (~3 min, 0 AI tokens)

1. Fetch upstream and inspect worktrees:
   ```bash
   git fetch upstream main
   vp run check:t4-worktrees
   ```
2. Create an isolated sibling worktree (never edit `main` directly during a sync) and install deps once:
   ```bash
   git worktree add ../t4code-sync-$(date +%Y%m%d) -b t4/upstream-sync-$(date +%Y%m%d) main
   cd ../t4code-sync-$(date +%Y%m%d) && vp i
   ```
3. Run the deterministic prep script to audit, multi-pass batch-apply clean commits (stripping `*/i18n/translations/*.json` and redlines), commit Passes 1–2, and emit complexity-balanced, **mathematically file-disjoint** buckets:
   ```bash
   vp run t4:sync-prep -- --apply --include-clean-locked --commit --out <scratch>/sync-plan
   ```
   - `t4:sync-prep` refuses to run `--apply` on `main` or a dirty worktree.
   - Review `summary.json` carefully:
     - **Never blindly trust `ALREADY_ABSORBED` or local T4 fixes** — spot-check every claimed overlap against `git show <sha>` (avoid partial-absorption gaps like `#47417`).
     - Any commit touching `pnpm-lock.yaml`, `patches/`, or major dependency upgrades (e.g. Effect minor bumps) is held in the bucket plan for an explicit port-vs-defer decision.

## Phase 2 — Balanced Parallel Disjoint Porting (~10–12 min)

- Spawn **1 `self` subagent per `bucket-k.json`** in parallel (up to 5 buckets; `t4:sync-prep` guarantees 0 overlapping files across buckets and balances heavy Server/Git/Worktree chains).
- Give every subagent these mandatory speed + safety guardrails:
  1. **Zero git mutations** (`add`/`commit`/`reset`/`checkout`/`clean` forbidden).
  2. **Strict file ownership**: only edit/create files listed in its `bucket-k.json`; never edit `*/i18n/translations/*.json`, `pnpm-lock.yaml`, `patches/`, `apps/marketing/`, `apps/docs/`, or `.t4-upstream-sync.json`.
  3. **Protect all locks** in `T4_CUSTOMIZATIONS.md` (especially Locks #1, #7, #8, #10, #13, #18, #19, #20, #27, #28, #30–#37).
  4. **Fast verification inside buckets**: run ONLY `vp lint` on touched `.ts`/`.tsx` files + **targeted `-t` tests** for the exact behaviors adapted. **Do NOT run full mega-suites** (`GitVcsDriverCore.test.ts`, `ClaudeAdapterV2.test.ts`, `storageCleanup.test.ts`, etc.) inside individual buckets.
  5. Report a concise table: `SHA | PR | Ported / Partial / Deferred | Lock preservation notes`.

## Phase 3 — Metadata, i18n, Formatting, Builds & Sharded Tests (~6–8 min)

1. Verify zero conflict markers across the worktree, update `.t4-upstream-sync.json` (`lastSyncedUpstreamCommit`, `lastSyncedAt`, `permanentlySkippedPrs`, `deferredPrs`, `history`), and commit the bucket work.
2. Sync i18n catalogs and **immediately run `vp fmt` on changed files** (collapses 290k pretty-printed JSON lines back to only real key diffs):
   ```bash
   node scripts/sync-t4-i18n.ts --ref <endSha> --base <startSha>
   git diff --name-only --diff-filter=d -z main | xargs -0 ./node_modules/.bin/vp fmt
   ```
3. Run fast static & build gates in parallel:
   - **Gates**: `vp run i18n:check`, `vp run check:t4-branding`, `vp run check:t4-locks main..HEAD`, `vp run check:t4-upstream-audit <endSha>..upstream/main` (must report 0 remaining), `vp lint` on all changed `.ts`/`.tsx` files, and `vp test run apps/server/src/provider/AgentContextBudget.test.ts`.
   - **Typechecks**: run per workspace (`@t3tools/contracts`, `@t3tools/shared`, `@t3tools/client-runtime`, `@t3tools/desktop`, `@t3tools/mobile`, `t3`, `@t3tools/web`) and confirm **0 new TS errors** vs `main`.
   - **Builds**: `vp run --filter t3 build` (verify 10 locale chunks and **no `pl-*.js`**) + `vp run --filter @t3tools/desktop build`.
4. **Sharded test verification**:
   - Server tests automatically isolate host `~/.gitconfig` (skipping slow global `core.hooksPath`) via `apps/server/src/testUtils/gitConfig.setup.ts`.
   - Because `apps/server` uses `fileParallelism: false`, split modified server test files across **2–3 concurrent `vp test run` invocations** (putting `GitManager.test.ts` / `GitVcsDriverCore.test.ts` in their own batch, and running targeted `-t` filters on unchanged mega-files).
   - **Known pre-existing `main` / macOS baseline failures** (do NOT waste time cross-checking `main` unless our sync changed that exact failure path):
     - `apps/server/src/cli/environment.test.ts` (`links a file of environments` — 120s timeout under host proxy)
     - `apps/server/src/cli/invocation.test.ts` (2 macOS `/var/folders` vs `/private/var/folders` symlink assertions)
     - `apps/server/src/project/ManagedProjectFolders.test.ts` (`symlinked Scratch` macOS `/var/folders`)
     - `apps/server/src/orchestration-v2/ProjectionStore.test.ts` & `Orchestrator.control-reads.test.ts` (`statement.stat("vmStep")` requires Node 26)
     - `apps/mobile/src/features/files/ZipArchiveView.test.tsx` (`uniwind` ESM subpath issue)
     - `apps/web/src/fileContextMenu.test.ts` (Lock #19 `icon: "external-link"` expectation)
     - `apps/web/src/components/chat/MessagesTimeline.browser.test.tsx` (3 pre-existing failures on `main`)
     - `apps/web/src/components/chat/ExpandedImageDialog.browser.test.tsx` (`scrolling pans` macOS wheel)

## Phase 4 — Split-Responsibility Dual Blind Review (~5–7 min, in parallel)

Create 2 read-only review threads via `create_threads` and dispatch both in parallel with `t4_thread_dispatch` against the clean committed sync worktree:

1. **Claude Opus 5.5** (`providerInstanceId: "claudeAgent"`, `model: "claude/claude-opus-5-5[1m]"`, `options: { effort: "medium" }`):
   - **Scope**: **Pure static read-only blind review** — audit every touched locked file vs `T4_CUSTOMIZATIONS.md`, verify `ALREADY_ABSORBED` / skipped / deferred PRs, i18n/branding/redlines, and `.t4-upstream-sync.json`.
   - **Speed rule**: explicitly instruct Opus 5.5 **NOT to run vitest/test suites** (except fast scripts like `check-t4-locks.ts`, `i18n-check.ts`, `check-t4-branding.ts`) so it finishes in **3–4 minutes**.
2. **GPT-6.2-Astra** (`providerInstanceId: "codex"`, `model: "gpt-6.2-astra"`, `options: { reasoningEffort: "high" }`):
   - **Scope**: **Focused adversarial runtime verification** — inspect high-risk adapted Server/Git/Worktree/Migration/Shared logic and run targeted tests only on adapted paths (fast by default via `gitConfig.setup.ts`; finishes in **6–8 minutes**).

Distinguish real porting regressions / omissions (fix immediately!) from pre-existing upstream edge cases identical to `upstream/main` (avoid introducing unnecessary drift on unlocked upstream files).

## Phase 5 — Land on `main`, Clean Up & Release Handoff (~3 min)

1. In `/Users/Ethan/Projects/t4code`:
   ```bash
   git merge --ff-only t4/upstream-sync-YYYYMMDD
   git worktree remove ../t4code-sync-YYYYMMDD
   git branch -d t4/upstream-sync-YYYYMMDD
   vp run i18n:check && vp run check:t4-branding && vp run check:t4-upstream-audit && vp run check:t4-worktrees
   ```
2. If the user asked to release immediately after syncing:
   - Do **not** `git push` (Release Manager owns push/tag/build/notarize/TestFlight).
   - Dispatch `T4 Code｜发布管理员` (`0539c9ed-8ec6-4cc4-a2a3-cb86ff6c7d22`) via `t4_thread_dispatch` with `main` HEAD SHA, summary of changes since the previous tag, `check:t4-worktrees` audit, and verification/review results.
   - **Immediately call `t4_thread_unwatch(threadTaskId=...)`** — per Ethan's rule, once handed off to `T4 Code｜发布管理员`, the upstream sync task is **complete** (the release manager continues autonomously without re-waking this thread).
