---
name: adversarial-review
description: >-
  Run cognitive-memory's two-phase adversarial review (high-recall Finder -> isolated
  source-quoting Refuter -> single-pass triage) on a commit range, branch diff, PR, or
  working tree — ideal for cross-model auditing of risky or cross-module diffs.
argument-hint: "[commit-range | branch | PR# | --working-tree] [--fix]"
---

# Cognitive Memory Cross-Model Adversarial Review

Separate **finding** (high recall, zero self-filtering) from **refutation** (isolated, source-quoted verification) so confirmation bias never leaks into fixes.

## Step 1: Resolve Scope & Run Mechanical Baseline

1. Parse `$ARGUMENTS`:
   - If empty: inspect `git status --short`. If dirty, review `git diff HEAD`; if clean, review `HEAD~1..HEAD`.
   - If a commit range (`a..b`), branch (`main...HEAD`), PR number (via `gh pr diff <number>`), or paths are provided, scope the review strictly to that diff.
   - Check if `--fix` was explicitly requested (default is **report-only**).
2. Run the deterministic verification harness FIRST:
   ```bash
   pnpm verify
   ```
   Report mechanical failures immediately — do not spend review findings repeating what Biome, `tsc -b`, Vitest, or `evals` already caught.
3. Collect the exact changed-file list (`git diff --stat <scope>`) and full diff hunks (or file list if very large).

## Step 2: Phase 1 — High-Recall Finder (Read-Only)

Spawn the **`adversarial-finder`** subagent with:
- The exact scope (`<range>` / PR / working tree)
- The list of changed files and diff hunks
- Strict report-only output (`F-01`, `SEVERITY`, `CONFIDENCE`, `path:line`, `RULE`, `CLAIM`, plus `Coverage` opened vs skipped).

## Step 3: Phase 2 — Isolated Refutation (One Finding Per Refuter)

For **every** `BLOCKER` and `WARN` finding returned by `adversarial-finder`:
- Spawn an isolated **`refuter`** subagent (parallelize independent refuters when there are multiple findings).
- Pass ONLY:
  1. The single finding (`ID`, `LOCATION`, `CLAIM`)
  2. The **verbatim text** of any `cognitive-memory` rule (`AGENTS.md` / `docs/adr/`) the finding relies on.
- Require the exact one-line verdict format:
  `VERDICT: refuted | holds | unverified` · `EVIDENCE: path:line — "exact quoted line"` · `WHY: one concise sentence`

Drop every `refuted` finding (keep a brief count so the caller sees noise was filtered). Keep `holds` and `unverified` findings clearly separated.

## Step 4: Spot-Check & Triage Report

1. Directly read and spot-check every surviving `holds` finding against the source file before reporting it.
2. Present a crisp, high-signal report:
   - **Scope & Harness:** exact git range/HEAD + `pnpm verify` result.
   - **Coverage:** files opened vs files in scope (explicitly call out anything skipped).
   - **Confirmed Findings (`holds`):** ordered `BLOCKER` → `WARN`, with `path:line`, quoted evidence, root cause, and suggested `/ratchet-fix` regression case.
   - **Unverified / Trade-offs:** any `unverified` items or `SUGGESTION` trade-offs requiring decision.
   - **Noise Filtered:** `N` findings refuted by isolated `refuter` (1-line summary list).
3. **Report-only by default:** Do NOT edit files unless `--fix` was passed or confirmed.
   - Post the verdict to GitHub only when the user asked for a PR comment.
   - If `--fix` IS requested: apply unambiguous `holds` fixes in **one clean pass** following `/ratchet-fix` (`Red -> Green -> Lock`), and re-run `pnpm verify` to confirm all gates pass.
