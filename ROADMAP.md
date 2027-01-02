# Cognitive Memory Roadmap (2026–2027)

> Grounded in 2026 empirical memory & agent harness research — see [docs/RESEARCH_2026.md](docs/RESEARCH_2026.md), [docs/ARCHITECTURE_V2.md](docs/ARCHITECTURE_V2.md), and [Architecture Decision Records](docs/adr/README.md).
>
> Live tracking: **[Engineering Board (Project)](https://github.com/users/n1ghter/projects/1)** · **[Milestones](https://github.com/n1ghter/cognitive-memory/milestones)** · **[Issues](https://github.com/n1ghter/cognitive-memory/issues)** · **[Discussions](https://github.com/n1ghter/cognitive-memory/discussions)** · **[Good First Issues](https://github.com/n1ghter/cognitive-memory/issues?q=is%3Aopen+is%3Aissue+label%3A%22good+first+issue%22)**

Our focus is building a **vendor-neutral, cross-tool, Markdown-first, zero-Ollama hybrid memory layer** for developers who work across multiple AI coding environments (Claude Code, Cursor, Antigravity, Windsurf, Codex, Cline).

---

## ✅ v2.0.0 — Zero-Ollama Hybrid Engine & Markdown-First Storage

### Stabilization, Security & Harness Foundation (planned as v1.6.0)

- [x] Federated `local` / `global` / `all` memory scope with model-sized global vector tables (`#119`)
- [x] Isolated `:memory:` global DB in test suite (zero pollution of `~/.cognitive-memory`) (`#119`)
- [x] Engine hardening: Ollama timeouts, O(1) bounded LRU cache, single-pass CTE cosine search, exact content deduplication, zero-copy `ref` pointers, external URI relations, 3-tier memory profiles (`#121`, co-authored with `@include9it`)
- [x] Hardened SSE transport (loopback default, localhost CORS, timing-safe Bearer auth for remote bind) (`#121`)
- [x] Full-stack CI (`ci.yml`), tag-verified `release.yml`, unified `pnpm verify` harness, zero root security alerts (`#122`)

### Milestone 2.0a: Zero-Dependency Hybrid Retrieval (`FTS5` + Optional Dense RRF)

- [x] **SQLite FTS5 (BM25) Index:** Always-on lexical search across `main` and `global` schemas with zero external dependencies (`#129`, `#137`).
- [x] **Graceful Zero-Ollama Mode:** `memory_store` and `memory_search` work reliably even when Ollama is offline or `EMBEDDING_PROVIDER=none` (`#129`, `#137`).
- [x] **Hybrid RRF Fusion:** Reciprocal Rank Fusion combining BM25 + optional dense embeddings (`sqlite-vec`), verified to beat both pure BM25 and pure vector baselines in `evals/` (`#130`, `#137`).
- [x] **Expanded Eval Harness:** Benchmark `bm25` vs. `dense` vs. `hybrid-rrf`, distractor noise stress tests, and automated CI regression floors (`#130`, `#137`).

### Milestone 2.0b: Markdown-First Truth, Temporal Graph & Auto-Dream

- [x] **Markdown-First Canonical Store & `reindex` CLI:** Treat Markdown/Obsidian notes (+ Git) as canonical truth; SQLite is completely rebuildable via `cognitive-memory reindex` / `memory_reindex` (`#131`, `#138`).
- [x] **Temporal Supersession:** `valid_from`, `valid_until`, and `superseded_by` columns + `supersedes` relation so updated facts cleanly replace stale ones (`100% resolved@1`, `0% stale leak`) (`#132`, `#138`).
- [x] **Zero-LLM Consolidation ("Auto Dream"):** Conflict-guarded lexical deduplication + decay pruning working without Ollama, with optional LLM synthesis when online (`#136`, `#138`).
- [x] **Bounded 1–2 Hop CTE Subgraph Retrieval:** Optional `includeGraph` (`graphDepth: 1 | 2`) in `memory_search` returning connected memories and `grounded_in` external pointers in one tool call (`#136`, `#138`).

---

## 🚧 v2.1.0 — Cross-Tool Portability, Deterministic Engine Boost & Hooks

On `main`, not released yet.

- [x] **Deterministic Eval Baseline Gate (`evals/baseline.json`):** Enforce committed offline baseline floors in CI plus Track D round-trip/grounding invariants and Track E dogfooding workflow (`#140`, `#152`).
- [x] **Deterministic Retrieval & Auto-Dream Boost:** Upgraded SQLite FTS5 to `porter unicode61`, code-aware tokenization & weighted `metadata` column (`#149`), calibrated IDF-weighted Default-Threshold Recall (`60.4% → 75.0%` at `100%` Negative Abstention, `#148`), and raised zero-LLM Auto-Dream dedup recall (`75% → 100%` at `100%` precision, `#150`) (`#153`).
- [x] **Minimal Anti-Smell `init` Templates & Lifecycle Hooks:** Replaced verbose `AGENTS.md` checklists with concise, idempotently managed templates and deterministic lifecycle hooks (`SessionStart` / `PreCompact` / `Stop` / `AutoDream`) (`#133`, `#154`).
- [x] **Cross-Tool Memory Bridges (`setup` + Importers + Obsidian Drift):** Deterministic importers for Claude Code (`MEMORY.md`) & Cursor (`.cursor/rules`), Obsidian zero-copy `ref` SHA-256 drift bridge (`memory_check_refs`), plus expanded atomic `setup` for Codex & Cline (`#134`, `#141`, `#142`, `#155`).
- [x] **Streamable HTTP Local Daemon:** Upgraded HTTP mode to MCP Streamable HTTP (`StreamableHTTPServerTransport` at `/mcp`, `/health`, graceful shutdown, backwards-compatible `/sse`) with loopback-first security defaults so multiple local IDEs share one warm daemon cleanly (`#135`).
- [x] **Zero Security Alerts:** Resolved the final moderate Dependabot advisory in frozen `ui/` (`#144`, `#147`).
- [x] **Search in Any Language & Relevance Over Background:** Word forms without per-language code, one relevance score instead of RRF and a fixed similarity threshold, and evals in six languages over recorded embeddings ([ADR 0006](docs/adr/0006-relevance-over-background-and-any-language.md), `#171`).
- [x] **Data Safety:** Memories no longer disappear with age, notes and database are compared with what they were at the last sync, several servers can share a vault, and an interrupted reindex, sync or upgrade loses nothing (`#170`).
- [x] **Safe Change of the Embedding Model:** Vectors carry the name of their model and are renewed in the background (`#175`).

---

## 🧭 v2.2.0 — Pluggable Embedders, Scale & Dogfooding Evals

- [x] **A Default Model for Any Computer:** `embeddinggemma-2:270m` instead of `qwen3-embedding:8b`, larger models offered by `setup`, and prefixes for each model ([ADR 0007](docs/adr/0007-small-default-model-and-model-profiles.md), `#143`).
- [ ] **Pluggable Embedders:** Clean `EmbeddingProvider` interface supporting `none`, local Ollama, OpenAI-compatible endpoints, or lazy-loaded local ONNX models with automatic deterministic fallback (`#143`).
- [ ] **Scale & Track E Dogfooding Benchmarks:** Large-corpus latency/memory benchmarks and continuous regression ingestion from real cross-tool usage.

---

## 🧊 Frozen / Maintenance-Only

- **3D Web UI Dashboard (`ui/`):** Kept functional and tested in CI as an optional read-only graph explorer, but no new Three.js/WebGL features are planned so engineering effort stays focused on retrieval accuracy, storage integrity, and cross-tool portability.
