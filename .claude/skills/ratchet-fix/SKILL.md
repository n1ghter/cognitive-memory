---
name: ratchet-fix
description: >-
  Execute cognitive-memory's 4-step Mechanical Ratchet (Red Track E eval / unit test ->
  Green minimal root-cause fix -> Lock in evals/baseline.json / tests/invariants.test.ts /
  CHANGELOG.md -> pnpm verify) to permanently close a confirmed bug or review finding.
argument-hint: "<issue# or finding description>"
---

# Cognitive Memory Mechanical Ratchet Fix (ADR 0004)

Close `$ARGUMENTS` using the mandatory 4-step Ratchet discipline so this failure class can never regress.

## Step 1: Red (Mandatory BEFORE Production Edits)

1. Add a deterministic offline regression case:
   - For retrieval, deduplication, temporal supersession, or Markdown round-trip bugs: add a Track E case to `evals/dataset.json` (and/or a property test in `tests/properties.test.ts` or targeted unit test in `tests/`).
   - For transport, CLI, hook, or invariant bugs: add a focused regression test in `tests/` (with `:memory:` DB isolation and `EMBEDDING_PROVIDER=none`).
2. Assert observable caller behavior — verify the test fails against the current unfixed code and cannot pass against a no-op implementation.
3. Run targeted `pnpm exec vitest run <test-file>` (or `pnpm eval:check`) and **empirically confirm it FAILS** before editing `src/`.

## Step 2: Green (Minimal Root-Cause Fix)

1. Fix the root cause cleanly inside `src/` while upholding `AGENTS.md` #1–#7 (deterministic-first, zero `console.log` in `src/`, loopback-safe HTTP, zero-Ollama offline fallback).
2. Never weaken, delete, or skip existing tests, eval cases, or baseline floors.
3. Run `pnpm exec vitest run <test-file>` and confirm the new regression passes.

## Step 3: Lock

1. If retrieval/dedup metrics improved, ratchet floors upward in `evals/baseline.json` (never lower any floor without an ADR and explicit maintainer `"yes"`).
2. If the bug exposed a missing structural repository guard, encode it deterministically in `tests/invariants.test.ts`.
3. Record notable user-facing fixes under `## [Unreleased]` in `CHANGELOG.md`.

## Step 4: Verify

1. Run full verification:
   ```bash
   pnpm verify
   ```
2. Report the Red failure, root cause, Green `pnpm verify` summary, and ready Conventional Commit message (`fix(<scope>): ...`).
