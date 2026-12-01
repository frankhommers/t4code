---
name: t4-boost
description: Cross-model adversarial verification workflow for T4 Code (implement, attack in isolated context with a different provider family, fix, and spot-check). Use when tackling tricky bugs, race conditions, concurrency/state-machine changes, security boundaries, or complex refactors where you want a fresh cross-provider challenger to try to break the solution with real tests.
---

# T4 Cross-Model Boost (`t4-boost`)

An adversarial verification loop built on T4 Code's native multi-provider orchestration:
**Implement → Isolated Cross-Model Attack → Verify & Fix → Spot-Check**.

Unlike a polite code review, the challenger runs in a **fresh, isolated context** on a **different model family** and is tasked with **actively trying to break the change** using source inspection and real tests.

## When to use

- Concurrency, locking, fencing, crash recovery, or state-machine changes
- Security boundaries, auth/RPC scopes, or cross-environment routing
- High-risk refactors touching locked T4 customizations (`T4_CUSTOMIZATIONS.md`)
- Tricky bugs where confirmation bias in the authoring thread is dangerous

Skip this for trivial copy edits, mechanical renames, or one-line fixes.

## Workflow

### 1. Author & Baseline Verify (Main Thread)

- Implement the smallest clean solution in the main thread.
- Run targeted unit tests, `vp lint`, and `vp fmt --check` on touched files so the challenger attacks a working baseline rather than syntax errors.
- Check `T4_CUSTOMIZATIONS.md` if any locked path is touched.

### 2. Launch an Isolated Cross-Model Challenger

- Call `orchestrator_capabilities` once in this thread if not already called.
- Pick a **different provider family** from the author:
  - Authored by Gemini or Claude → delegate to Codex **`gpt-6.2-astra`** (`reasoningEffort: "high"` for core/concurrency changes, `"medium"` for standard).
  - Authored by Codex → delegate to Claude **`claude/claude-opus-5-5[1m]`** (`effort: "medium"`, or `"high"` for heavy architecture) or Gemini.
- Launch a fresh `delegate_task` (`mode: "async"`) with a brief that includes:
  1. **Goal & invariants** (what must hold true, including any relevant `T4_CUSTOMIZATIONS.md` lock invariants).
  2. **Exact changed files / commit range** (and explicit instruction not to touch unrelated dirty files).
  3. **Adversarial mandate**:
     - Do **not** Rubber-stamp or list style nits.
     - Actively try to break the implementation: race conditions, ordering/reentrancy bugs, partial-failure/crash states, stale writes, idempotency replays, permission bypasses, resource leaks, and regressions on adjacent paths.
     - Run targeted existing tests and write/run targeted reproduction checks when suspicious (never launch dev servers or run repo-wide suites).
     - Classify findings strictly as `blocker` (correctness/security/data-loss), `bug` (edge-case defect), or `no-issues`, with exact `file:line` and concrete trigger path for every finding.
- End your turn after dispatching `delegate_task` and wait for wakeup (never poll).

### 3. Verify Findings & Fix in Main Thread

- Verify **every** finding against the real source before editing.
- Dismiss false positives explicitly with a short factual reason.
- Fix all confirmed `blocker` / `bug` findings directly in the main thread (do not spawn another delegate for small fixes).
- Add a focused regression test for every confirmed bug so it cannot silently recur.

### 4. Bounded Re-Check & Final Gate (Max 2 Attack Rounds)

- If Round 1 uncovered any `blocker` or non-trivial state-machine fix, launch **one** fresh `delegate_task` (never reuse the prior delegate via `t3_thread_send`) passing the updated diff, what changed, and any dismissed objections.
- Stop once the challenger reports clean or after 2 rounds max (escalate remaining ambiguity to the user rather than looping).
- Run final targeted verification before committing:
  - Affected `vp test run <files>`
  - `vp lint` and `vp fmt --check` on changed files
  - Owning package `typecheck`
  - `vp run check:t4-branding` and `vp run check:t4-locks` when locked/user-facing files changed
