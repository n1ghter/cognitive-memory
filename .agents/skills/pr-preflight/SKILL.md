---
name: pr-preflight
description: Concise semantic pre-PR checklist for cognitive-memory covering verification, Track E regressions, spawned E2E, changelog/PR hygiene, and targeted adversarial review.
---

# PR Preflight Checklist

Run these semantic checks before opening or merging any PR:

1. **Mechanical gate first:** Run `pnpm verify` (or `pnpm verify:fast` while iterating when `ui/` is untouched, then full `pnpm verify` before opening the PR). Never duplicate Biome, TypeScript, Vitest, or eval-gate checks manually in prose.
2. **Regression ratchet (ADR 0004):** Every retrieval, deduplication, or temporal bug fix MUST add a Track E regression case in `evals/dataset.json` or `tests/`. Never lower any floor in `evals/baseline.json` without an ADR and explicit maintainer approval.
3. **Compiled CLI & transport E2E:** Changes to CLI commands, lifecycle hooks (`src/hooks/**`), or HTTP/SSE transport (`src/server/**`) MUST pass spawned E2E verification against `dist/index.js` with `REQUIRE_DIST_E2E=1`.
4. **Changelog & PR creation:** Record user-facing changes under `## [Unreleased]` in `CHANGELOG.md`. Open PRs with `gh pr create --body-file <tmpfile>` including `Closes #<issue>` (avoid inline multiline `--body` in PowerShell).
5. **Targeted adversarial review:** Run `adversarial-review` ONLY for risky or cross-module diffs touching `src/db.ts`, `src/retrieval.ts`, `src/server/http.ts`, `src/tools/consolidate.ts`, `src/tools/obsidian_bridge.ts`, or `src/hooks/**`.
