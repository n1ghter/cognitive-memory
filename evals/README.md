# Cognitive Memory Evaluation Harness (`evals/`)

Grounded in [ADR 0002 (Deterministic-First Engineering)](../docs/adr/0002-deterministic-first-engineering.md) and [ADR 0004 (Continuous Harness Engineering)](../docs/adr/0004-continuous-harness-and-eval-driven-development.md), every retrieval, deduplication, temporal, and storage invariant is measured quantitatively and guarded by committed offline baseline floors in [`evals/baseline.json`](./baseline.json).

## Evaluation Tracks

| Track | Scope | Deterministic Offline Gate |
| --- | --- | --- |
| **Track A — Retrieval Matrix** | Benchmarks `bm25` (zero-Ollama FTS5), `vector`, and `hybrid` on `Recall@K`, `Hit@1`, `MRR`, `nDCG@K`, `Default-Threshold Recall`, and `Negative Abstention` | Enforced in `pnpm verify` & `pnpm eval:check` |
| **Track B — Contradiction & Temporal Supersession** | Verifies updated facts (`supersedes`) rank `#1` (`100% resolved@1`) with `0%` stale leaks | Enforced in `pnpm verify` & `pnpm eval:check` |
| **Track C — Distractor Noise Stress** | Injects 60 unrelated distractor memories (`--noise 60`, modeled after `arXiv:2605.15184`) to verify precision resilience | Enforced in `pnpm verify` (`hash-hybrid-noise60`) |
| **Track D — Round-Trip & Grounding Invariants** | Verifies lossless Markdown ↔ SQLite `memory_export` → `memory_reindex` fidelity across profiles, zero-copy `metadata.ref` pointers, internal/external edges, temporal metadata, and `is_active = 0` placeholders | Enforced in `pnpm verify` (`roundTripPassRate: 1.0`) |
| **Track E — Real Dogfooding Regressions** | Continuous regression ingestion from daily cross-tool usage (Claude Code, Cursor, Antigravity) | Permanent cases appended to `evals/dataset.json` |
| **Track F — Languages** | Asks the same questions in English, Russian, Latvian, German, Chinese and Japanese, by words only and with recorded embeddings of real models | Enforced in `pnpm verify` (`tests/multilingual.test.ts`) |

## Commands

```bash
# Full deterministic CI baseline check (zero Ollama required)
pnpm eval:check

# Compare bm25 vs vector vs hybrid under 60-distractor noise
npx tsx evals/run.ts --embedder hash --mode compare --noise 60 --check-baseline

# Pure zero-Ollama SQLite FTS5 BM25 scorecard
npx tsx evals/run.ts --embedder none --mode bm25 --check-baseline

# Live scorecard against local Ollama embeddings
pnpm eval

# Six languages, by words only and with recorded embeddings (zero Ollama required)
pnpm eval:languages
```

## Track E: Real Dogfooding Regression Workflow

Whenever a real session uncovers a retrieval miss, false positive on an unrelated query, false dedup merge, or stale contradiction leak:

1. **Sanitize the example:** Rewrite the memory text and query in English with zero personal paths, credentials, or private data (see `AGENTS.md` Invariant #5).
2. **Add a permanent regression case** to [`evals/dataset.json`](./dataset.json) under `memories`/`queries` (with appropriate category: `lexical`, `paraphrase`, `cross-lingual`, or `negative`), `dedupPairs`, `contradictions`, or `roundTrip`.
3. **Reproduce failure offline** via `pnpm eval:check` or `pnpm test tests/evals.test.ts`.
4. **Fix the engine deterministically** and verify all tracks pass.
5. **Ratchet `evals/baseline.json` upward** when quality improves. Never silently lower baseline floors without explicit justification in a PR and ADR.

## Track F: Languages

[`multilingual/`](./multilingual) holds invented facts and questions about them, with the same meaning in every language. Apart from the few cross-lingual questions in `dataset.json`, it is the one place where eval text is deliberately not English. The questions cover inflected words, paraphrases, keywords, exact names, mixed languages, negation and long questions. Some have no answer, and many of those share words with a fact that does not answer them.

| File | English and Russian | Latvian, German, Chinese and Japanese | Use |
| --- | --- | --- | --- |
| `tuning.json` | 80 facts, 195 questions (52 without an answer) | 30 facts, 45 questions (15 without an answer) | Choose rules and thresholds here |
| `heldout.json` | 48 facts, 140 questions (48 without an answer) | 18 facts, 28 questions (11 without an answer) | Check a finished change, once |
| `long.json` | 37 notes in English, 109 questions in both languages (30 without an answer) | none | Part of the held-out questions |

The first two files also hold `updates`: facts that changed, each as an old memory and a newer one in other words (12 and 10 pairs, in English and Russian). The queries repeat the old fact, state yet another value, or ask, and have to find both memories. A rule that compares results with the best one hides the newer fact here.

The facts are single sentences. `long.json` holds notes as agents write them: several facts each, in 230 to 1,490 characters. A fact among others looks less similar to a question about it, so a limit that suits the single facts hides many of the notes. The column `with weak` also counts what comes along as `weak_matches`.

Don't tune on the held-out questions. If you change a rule after you have seen their results, say so in the PR.

`multilingual/vectors/` holds the embeddings that real models produced for these texts, so that the evals run anywhere and always give the same result. They are rewritten in fewer dimensions and rounded to one byte each, which changes a similarity by less than 0.01. The hash embedder of the other tracks only sees shared words, so it cannot show whether a relevance rule works.

```bash
pnpm eval:languages                   # tuning questions
pnpm eval:languages --split heldout   # last check of a finished change

# Add a model: embeds all texts with local Ollama and writes a file of about 340 KB
EMBEDDING_MODEL=embeddinggemma pnpm eval:languages --record
```

Floors in `baseline.json` are the measured values rounded down to steps of 5 points. A single question can move a result by several points, so small differences mean little. The texts were written by an AI model, and the Latvian, German, Chinese and Japanese ones were not checked by native speakers.
