# Cognitive Memory MCP Server

[![License](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](https://opensource.org/licenses/Apache-2.0)
[![NPM Version](https://img.shields.io/npm/v/@cemised/cognitive-memory.svg)](https://www.npmjs.com/package/@cemised/cognitive-memory)
[![CI](https://img.shields.io/github/actions/workflow/status/n1ghter/cognitive-memory/ci.yml?branch=main&label=CI)](https://github.com/n1ghter/cognitive-memory/actions)
[![TypeScript](https://img.shields.io/badge/TypeScript-Ready-blue.svg)](https://www.typescriptlang.org/)
[![Testing](https://img.shields.io/badge/Tested_with-Vitest-yellow.svg)](https://vitest.dev/)
[![PRs Welcome](https://img.shields.io/badge/PRs-welcome-brightgreen.svg)](CONTRIBUTING.md)
[![Support me on Ko-fi](https://img.shields.io/badge/Support_me_on-Ko--fi-ff5f5f.svg?logo=ko-fi&logoColor=white)](https://ko-fi.com/cemised)

<p align="center">
  <img src="assets/hero.png" alt="Cognitive Memory Architecture" width="800">
</p>

**A vendor-neutral, local-first MCP memory engine shared across all your AI coding tools.**

Native auto-memory in Claude Code, Cursor, Antigravity, and Windsurf locks your project knowledge inside each tool's silo. **Cognitive Memory** provides one portable, inspectable, local memory layer across every MCP-compatible agent — combining fast SQLite storage, federated project + global scopes, zero-copy Obsidian/Markdown pointers, and an automated retrieval eval harness.

> 📖 **Architecture, ADRs & Collaboration:** [docs/RESEARCH_2026.md](docs/RESEARCH_2026.md) · [docs/ARCHITECTURE_V2.md](docs/ARCHITECTURE_V2.md) · [ADRs](docs/adr/README.md) · [ROADMAP.md](ROADMAP.md) · [Project Board](https://github.com/users/n1ghter/projects/1) · [Wiki](https://github.com/n1ghter/cognitive-memory/wiki) · [Milestones](https://github.com/n1ghter/cognitive-memory/milestones) · [Discussions](https://github.com/n1ghter/cognitive-memory/discussions)

---

## ✨ Key Capabilities (v2.0)

- **Zero-Ollama by Default (SQLite FTS5 BM25 + Optional Embeddings):** Works out of the box with zero external services (`EMBEDDING_PROVIDER=none` or automatic offline fallback). When local Ollama is running, words (BM25) and meaning (`sqlite-vec` cosine) are scored together, so search also finds reworded facts.
- **Search in Any Language:** Word forms are joined, and Chinese and Japanese text is split, without language settings. Tested in English, Russian, Latvian, German, Chinese and Japanese ([ADR 0006](docs/adr/0006-relevance-over-background-and-any-language.md)).
- **Markdown-First Canonical Truth (`memory_reindex` / `cognitive-memory reindex`):** Memories are also Markdown notes with YAML frontmatter (`profile`, `status`, `valid_from`, `valid_until`, `superseded_by`) that you can read and edit in Obsidian. `memory_sync` merges changes in both directions, and the index can be rebuilt from the notes without Ollama. The hooks of `init` only write notes, so an edit reaches the memory with the next `memory_sync`. Whatever you write into an exported note becomes part of its memory; if the memory changed in the meantime, your version is kept in `.trash/`. You can rename exported notes and sort them into folders of the vault.
- **Temporal Supersession & Bounded 1–2 Hop Graph:** Pass `supersedes` on `memory_store` so updated facts cleanly replace outdated ones (`100%` contradiction resolution, `0%` stale leaks) while preserving history (`includeSuperseded: true`). Enable `includeGraph: true` (`graphDepth: 1 | 2`) to fetch directly linked context and external `grounded_in` pointers in a single call.
- **Cross-Tool Portability:** One memory store usable simultaneously from Antigravity, Claude Code, Claude Desktop, Cursor, Windsurf, Copilot, and OpenCode (`npx -y @cemised/cognitive-memory setup`).
- **Federated Scopes (`local` | `global` | `all`) & 3-Tier Profiles (`user` | `working` | `agent_core`):** Isolate project context while sharing user-wide conventions globally.
- **Zero-LLM "Auto Dream" Consolidation:** Conflict-guarded lexical deduplication that never discards memories because of age and runs without any LLM.
- **Hardened Transports & Continuous Eval Harness:** Stdio default + loopback-first SSE mode (localhost CORS, timing-safe Bearer auth required for remote bind), plus `pnpm verify` and `evals/` benchmarking BM25 vs. Vector vs. Hybrid, six languages, distractor noise, and temporal contradictions.

---

## 🚀 Quick Start

### Prerequisites

- Node.js **v24+** (v22 works from 22.14 on)
- `pnpm` **v9+** (for building from source)
- **Optional:** [Ollama](https://ollama.com/download), to [search by meaning](#3-search-by-meaning-optional)

### 1. Connect Your AI Editors (Once Per Machine)

Auto-detects installed editors (Antigravity, Cursor, Claude Desktop, Claude Code, Copilot, Windsurf, OpenCode, Codex, Cline) and adds the MCP server config:

```bash
npx -y @cemised/cognitive-memory setup
```

Restart the editor afterwards. The editors then start the installed version, also without a network. To update it, close your editors and run `setup` again: on Windows, npm cannot replace the files of a server that is running.

### 2. Initialize a Project (Optional)

```bash
cd my-project
npx -y @cemised/cognitive-memory init
```

With the hooks that `init` adds for Claude Code, every new session starts with the memories stored for all projects (`scope: "global"`, at most 20).

### 3. Search by Meaning (Optional)

Without a model, search compares words. With one, it also finds facts that are worded differently or stored in another language. Install an up-to-date [Ollama](https://ollama.com/download), which runs the model on your computer, and download the default model:

```bash
ollama pull embeddinggemma-2:270m
```

Search uses it from then on. With any of these models, nearly every right memory reaches the agent. They differ in how often they also return something that does not fit:

| Model | Download | Right memory shown | Same for longer notes | No results if there is no answer | Suits |
| --- | ---: | ---: | ---: | ---: | --- |
| No model, words only | – | 61% | 39% | 71% | |
| `embeddinggemma-2:270m` (default) | 0.3 GB | 97% | 91% | 69% | Any computer |
| `qwen3-embedding:8b` | 4.7 GB | 98% | 93% | 76% | Strong computers |
| `huggingface.co/p4ulbr4dl3y/giga-embeddings-instruct-480M-0826-GGUF:Q8_0` | 0.5 GB | 98% | 96% | 86% | Any computer |
| `huggingface.co/ai-babai/giga-embeddings-0826-3b-gguf:Q4_K_M` | 2.0 GB | 99% | 99% | 88% | Strong computers |

The numbers come from the held-out questions of the [evals](evals/README.md#track-f-languages), in six languages; the longer notes are in English, with questions in English and Russian ([more](docs/adr/0007-small-default-model-and-model-profiles.md#consequences)). `weak_matches` count as shown, but not as results. A strong computer has a graphics card with 8 GB, or Apple Silicon and 16 GB; `setup` names the models that suit yours. Both Giga-Embeddings are by Sber, which promises Russian and English only, and their files for Ollama are community builds.

To use another model, pull it. Then close your editors and name it once for all of them:

```bash
npx -y @cemised/cognitive-memory setup --model qwen3-embedding:8b
```

`ollama pull` of Giga-Embeddings 3B can end with `no Location header in response`. Ollama 0.40.26 stumbles over the licence file, after the model itself has arrived. This completes it:

```bash
curl http://127.0.0.1:11434/api/create -d '{"model": "huggingface.co/ai-babai/giga-embeddings-0826-3b-gguf:Q4_K_M", "files": {"model.gguf": "sha256:6107a9c6639d275c708fa227d5a3cfb285b2cc4b123ef39b1fecb760bd4ef5c0"}}'
```

`EMBEDDING_MODEL` in the `env` of a server goes before that choice, and `EMBEDDING_PROVIDER=none` turns models off. Memories that the model has not read yet are embedded in the background, a part with every search; `cognitive-memory embed` does it at once. If you have `qwen3-embedding:8b`, the default up to version 2.1, and not the new one, it stays in use.

### Manual MCP Configuration

```json
{
  "mcpServers": {
    "cognitive-memory": {
      "command": "npx",
      "args": ["-y", "--prefer-offline", "@cemised/cognitive-memory"]
    }
  }
}
```

### Where Your Memories Are

| What | Default location | Setting |
| --- | --- | --- |
| Project memories | `memory.sqlite` in the project: the root of the git repository, or the folder where you start the editor if there is none | `MEMORY_DB_PATH` in the server's `env` |
| Markdown notes | `memories_export/` beside the database (`memories_export_work/` for a `work.sqlite`) | `vaultPath` of a tool call |
| Global memories | `~/.cognitive-memory/global-memory.sqlite` | `MEMORY_GLOBAL_DB_PATH` in the server's `env` |

**One repository, one memory:** Sessions in a subfolder or in a linked git worktree use the memory of the main checkout. A submodule has its own. If version 2.0.0 made a `memory.sqlite` in the folder where you start the editor, it stays in use there.

**Editors with one server for all projects:** Some editors, for example Cursor, Antigravity and Claude Desktop, start a server from the config that `setup` writes once for all windows and do not tell it which project you are in. All projects share one memory there, and the log of the server names its file. In Cursor, a project gets its own if you add the server to the `.cursor/mcp.json` of the project, with `"env": { "CLAUDE_PROJECT_DIR": "${workspaceFolder}" }`, the variable with which Claude Code names the project.

**One database for all projects:** Usually each project has its own memory, and facts for all of them are global. If you want a single database instead, let `MEMORY_DB_PATH` name the same file everywhere, with its full path. In Claude Code, set it in the `env` of `~/.claude/settings.json`, because hooks do not get the `env` of a server. The notes of all projects then lie beside that file. To take over what a project already knows, call `memory_sync` in it before you change the setting. Then copy the notes from its `memories_export/` into the common folder, and the next `memory_sync` reads them.

If the server is started in the file system root, as Claude Desktop does on macOS, or in a folder where it cannot write, project memories and notes go to `~/.cognitive-memory/` as well.

**Memories stay out of your commits:** The server adds its database to `.git/info/exclude`, and `init` adds it to `.gitignore`, which `npm publish` respects as well. The notes folder has its own `.gitignore`. Delete the line `*` in it if you want to share the notes with your team. Tools that ignore these rules, such as `docker build`, still see the files, so choose a path outside the project for them.

**Notes are memories:** `memory_sync` brings what you change in the notes into the memory, and the other way round. You can rename notes and move them to folders inside the notes folder. If you delete a note, its memory is switched off. Put the note back, and it is on again. A copy of a note belongs to the same memory: give it an `id:` of its own before you write another fact into it, and keep backups and archives outside of the notes folder, or in a folder whose name starts with a dot. Two databases must not share a notes folder.

**Switched off is not gone:** Version 2.0.0 switched memories off that nobody had deleted: all exported ones after a few syncs, and those that nobody had used for some weeks. `npx -y @cemised/cognitive-memory restore`, run in the project, lists such memories. `restore --all` switches them on again, and `restore <id>` also brings back a deleted one, unless it was a hard delete. Restart every editor after the update: a server of version 2.0.0 that is still running switches them off again with its next sync.

### Docker / Local HTTP Mode

```bash
MCP_AUTH_TOKEN="your-secret-token" docker compose up -d
claude mcp add --scope user --transport http cognitive-memory http://127.0.0.1:3000/mcp \
  --header "Authorization: Bearer your-secret-token"
```

The second command connects Claude Code. Other editors need the same address and header. All of them share one project database, so memories of different projects are not kept apart as they are with `setup`. The database and the notes are in Docker volumes; `docker-compose.yml` says how to use a folder of yours for the notes and how to add Ollama.

Without Docker, `npx -y @cemised/cognitive-memory http` binds strictly to `127.0.0.1:3000`. Binding to a non-loopback host (`MCP_HOST=0.0.0.0`) requires `MCP_AUTH_TOKEN`.

---

## 🛠️ Exposed MCP Tools

| Tool                 | Purpose                                                                                                                                                                                                             |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `memory_search`      | Search by words (FTS5 BM25) and optional embeddings (`mode: hybrid \| bm25 \| vector`). `results` fit the query; if there are fewer than three, the closest others come along as `weak_matches`. Takes `scope` (`all` by default, or `local` \| `global`), `profile`, `includeSuperseded`, and bounded 1–2 hop `includeGraph` (`graphDepth: 1 \| 2`). |
| `memory_store`       | Store a memory (zero-Ollama safe) with exact deduplication, `scope`, `profile`, `importance`, zero-copy `metadata.ref` pointers, and `supersedes`, which replaces an older memory as a whole and returns its text. |
| `memory_relate`      | Create a typed graph edge between two memory nodes or link a memory to an external `obsidian://` / `vault://` URI (`grounded_in`, `references`).                                                                    |
| `memory_sync`        | Bidirectional sync between local Markdown/Obsidian notes and SQLite.                                                                                                                                                |
| `memory_export`      | Export the active memories and their relations to Markdown files.                                                                                                                        |
| `memory_reindex`     | Wipe and rebuild the local SQLite FTS5 + optional vector index from canonical Markdown files (`cognitive-memory reindex`). Refuses to run if an active memory has no note or an outdated one, unless `force` is set. Memories that are switched off stay as they are.                                                            |
| `memory_consolidate` | "Auto Dream" merging of identical memories, never age-based removal; similar pairs are only suggested.                                                                                                        |
| `memory_delete`      | Switch off a specific memory, local or global (default, `cognitive-memory restore <id>` undoes it), or erase it (`hard: true`).                                                                                                                                                       |
| `memory_check_refs`  | Report which notes that a memory points to (`metadata.ref`) have changed or disappeared since. |
| `memory_clear_all`   | Wipe all local memories, vectors, and edges (`confirm: true` required). Markdown notes stay, and the next `memory_sync` reads them again.                                                                                                                                             |

---

## 🧪 Verification Harness & Evals

Every change is verified through a single local & CI harness command:

```bash
pnpm install
pnpm rebuild better-sqlite3 sqlite-vec
pnpm verify          # Biome, tsc, build, tests and eval gates, then the build and tests of the UI
```

Run retrieval scorecards directly:

```bash
pnpm eval                                                # live hybrid search via local Ollama
pnpm eval:ci                                             # deterministic offline hash baseline
pnpm exec tsx evals/run.ts --embedder none --mode bm25   # pure zero-Ollama SQLite FTS5 BM25
pnpm exec tsx evals/run.ts --embedder hash --mode compare --noise 60
pnpm eval:languages                                      # six languages, recorded embeddings of real models
```

**Deterministic Offline Benchmark (`k=5`, 26 memories, 30 queries, 4 temporal contradictions, 16 dedup pairs):**

| Mode                      |  Recall@5 |     Hit@1 |       MRR |    nDCG@5 | Default-Threshold Recall | Neg Abstention |     Contradictions@1 |
| ------------------------- | --------: | --------: | --------: | --------: | -----------------------: | -------------: | -------------------: |
| `bm25` (zero-Ollama)      |     83.3% |     70.8% |     75.1% |     76.8% |                    75.0% |         100.0% |     100.0% (0% leak) |
| `vector` (hash baseline)  |     81.3% |     70.8% |     74.8% |     75.3% |                    14.6% |         100.0% |     100.0% (0% leak) |
| **`hybrid` (both)**       | **87.5%** | **79.2%** | **81.0%** | **82.6%** |                **75.0%** |     **100.0%** | **100.0% (0% leak)** |

The tests compare this table with the evals. It counts `results` only, not `weak_matches`. Only 6 of the queries have no answer, and the thresholds were chosen with them, so expect less silence in practice. [ADR 0006](docs/adr/0006-relevance-over-background-and-any-language.md#consequences) lists results for held-out questions in six languages, with and without a model.

Optional read-only 3D Graph Explorer:

```bash
npx -y @cemised/cognitive-memory dashboard   # opens http://localhost:3000; --port 3001 uses another port
```

---

## 🏗️ Project Layout

- `src/db.ts` — SQLite connection manager, federated `main` + `global` schemas, dynamic `sqlite-vec` tables.
- `src/cache.ts` — O(1) bounded LRU L1 + SQLite L2 embedding cache.
- `src/ollama.ts` — Timeout-hardened native `fetch` client for Ollama.
- `src/tools/` — Core MCP tool implementations (`search`, `store`, `graph`, `sync`, `export`, `import`, `consolidate`, `delete`, `clear`).
- `src/cli/` — `setup` (multi-editor config injection) and `init` (project templates).
- `evals/` — Golden dataset and deterministic/live retrieval scorecard runner.
- `docs/` — 2026 empirical research memo (`RESEARCH_2026.md`), v2.0 architecture (`ARCHITECTURE_V2.md`), and Architecture Decision Records (`docs/adr/`).
- `ui/` — Optional React + Three.js force-graph dashboard (maintenance-only).

---

## 🤝 Contributing & License

- Read [CONTRIBUTING.md](CONTRIBUTING.md) and [SECURITY.md](SECURITY.md) before opening a PR.
- Licensed under the [Apache 2.0 License](LICENSE).

**Author:** [Eduards Čemis](https://www.linkedin.com/in/cemised/)

[![ko-fi](https://ko-fi.com/img/githubbutton_sm.svg)](https://ko-fi.com/V5Z6212C4G)
