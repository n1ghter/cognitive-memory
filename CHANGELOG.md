# Changelog

All notable changes to this project will be documented in this file.

## [Unreleased]

### Fixed

- **A model also helps to find the first memories (`#143`):** With up to three memories, search compared their similarity with one fixed value. `qwen3-embedding:8b` missed up to 15% of the answers by it, and EmbeddingGemma 2, which rates all texts as fairly similar, returned every memory for nearly every question. Search now knows the usual similarity of the models that were measured.
- **Models that rate unrelated texts near zero work as well as others (`#143`):** Search took such vectors for broken ones, so Giga-Embeddings found fewer answers than it can.
- **Memories that version 2.0.0 switched off come back:** After a few syncs, it switched off all memories of a project and then erased their notes, without a message. The next `memory_sync` switches on those whose notes are still there, `cognitive-memory restore` all others. A search that finds nothing says how many memories are off although no deletion was recorded. Restart every editor after the update, because a running server of version 2.0.0 would switch them off again.
- **A note that you put back is a memory again:** If you removed the note of a memory and restored it later, for example from a backup, the memory stayed switched off.
- **A note that you delete is deleted everywhere:** `memory_sync` names the memories that it switched off because you deleted their notes (`removed`). If you use several notes folders, the other notes of these memories go to `.trash/`.
- **Works in Claude Desktop on macOS:** Claude Desktop starts servers in `/`, which is read-only, so the server configured by `setup` stopped with `unable to open database file`. Started in the file system root, it now keeps `memory.sqlite` and `memories_export/` in `~/.cognitive-memory/`. A database that an earlier version created in the root folder itself stays there; set `MEMORY_DB_PATH` to keep using it.
- **`setup` keeps the permissions of the configs it changes:** On macOS and Linux, a private `~/.claude.json` or `claude_desktop_config.json` (mode 600, can hold API keys) became readable for other users. A symlinked config is now updated in place instead of being replaced by a copy.
- **A quote in the path of the global database no longer stops the server.**
- **Memories no longer disappear with age:** `memory_consolidate` (also run by the `Stop` and `PreCompact` hooks) multiplied importance by a decay factor on every run and deactivated anything below 0.25, so even a memory of importance 1.0 was lost after about two idle weeks. Consolidation now only merges identical memories; `decayed_or_updated` and `pruned` stay in the result as 0. The status now says whether deduplication completed or failed instead of claiming it runs in the background. `cognitive-memory restore` brings back memories that earlier versions let fade.
- **Sync and reindex respect deletions, and only deletions:** Deletions are recorded in a new `deleted_memory` table. `memory_sync` removes a Markdown note only if its memory was explicitly deleted, and deleted memories no longer return through a lingering note. If all exported notes vanish at once, even a single one (for example an emptied vault), sync reports an error instead of deactivating every memory. Notes of superseded memories are refreshed on export.
- **`memory_reindex` refuses to lose data:** It checks the vault before touching the database and stops if active memories have no Markdown note, or if notes are older than their memory, which would undo later changes. A replaced fact stays replaced even if a note still shows it as active, unless you edited that note since. Pass `force` (CLI: `--force`) to rebuild from the notes anyway.
- **`memory_reindex` keeps memories that are switched off:** It erased memories that were deleted without `hard`, or that version 2.0.0 had let fade, although nothing else held their text.
- **Hard delete no longer breaks the next store:** The vector is purged with its memory; orphaned vectors from earlier versions are cleaned up when their rowid is reused.
- **`memory_clear_all` says what it keeps:** It claimed that everything was gone, but the Markdown notes stay, and the next `memory_sync` reads them again.
- **Global memories can be deleted and related:** `memory_delete` and `memory_relate` find the memory in either database; relating memories across databases fails with a clear error.
- **A search with `includeGraph` shows no deleted memories:** It returned the text of deleted memories that were related to a result, and what only they led to.
- **A memory that was replaced can be deleted:** Searches with `includeSuperseded` or `includeGraph` still returned its text, and an export with `includeSuperseded` wrote it into a note.
- **`supersedes` no longer fails silently:** An unknown ID is rejected before anything is stored, a memory in the other database can be superseded, and it also works when the new text already exists.
- **Replacing a replaced fact leaves one active fact:** If two agents replaced the same memory, or one agent used an old ID, both new facts stayed active and contradicted each other. In that case, `memory_store` now stores nothing and shows the fact that is current, so that the agent can replace it or keep both.
- **Correcting one fact of a longer memory no longer loses the others unnoticed:** The new text replaces the whole memory, and searches no longer find what else it said. `memory_store` now returns the old text and asks to store what else in it is still true. The descriptions of `memory_store` and `memory_delete` say that they act on the whole memory, and `PROMPT.md` no longer tells agents to delete a memory in order to correct it.
- **A corrected global fact stays global:** A fact that replaced a global one was stored in the current project unless the agent asked for `scope: "global"`, so all other projects lost it. It now goes to the database of the fact it replaces, and a local memory can no longer replace a global one.
- **Consolidation no longer replaces facts that only look alike:** Similar wording or embeddings do not prove the same meaning ("cache on" / "cache off"), and texts generated by an LLM were stored unchecked. `memory_consolidate` now merges only memories with the same text and profile, and returns other similar pairs as `suggestions` without changing them. The conflict guards behind these suggestions now also cover Russian.
- **First write no longer fails when another server is writing:** With two MCP servers on one database, the first `memory_store` or import of a process could fail at once with `database is locked`, and that memory was not saved. These transactions now take the write lock up front and wait for the other writer. Storing a known fact again and consolidation also read under that lock, so they no longer rely on a copy the other server has just deleted.
- **Sync no longer destroys the last copy of a note:** Notes of soft-deleted memories move to `.trash/` in the vault instead of being erased; only a hard delete erases the note. Notes you wrote yourself are never moved or erased, only those written by `memory_export`. An edited note without quoted text is reported and no longer empties the stored memory.
- **Consolidation respects profiles:** Memories of different profiles (`user`, `working`, `agent_core`) are never merged.
- **`memory_consolidate` no longer stops the server for long:** For every pair of memories it split both texts into words again. With 1,000 memories of 200 words that took about 20 seconds, in which the server answered nothing. It now takes less than a second, and while it compares vectors, other calls get their turn.
- **Reindex keeps what notes do not carry:** Memory ids, creation dates, unknown start dates (`valid_from`), access history, an importance of 0, superseded memories without a note and relations added after the last export survive `memory_reindex`. Export also adds later relations to notes the user has not edited.
- **Export no longer fails on memories without `updated_at`:** One superseded memory with an empty `updated_at` stopped the whole export.
- **The missing-notes guard ignores unrelated files:** A leftover `README.md` in an emptied vault no longer switches it off.
- **`memory_relate` rejects unknown memories:** It no longer leaves relations or placeholders that point to nothing.
- **A failed reindex changes nothing:** `memory_reindex` used to empty the database before reading the notes. It now reads and embeds all notes first and replaces everything in one transaction, so an unreadable note or a killed process leaves the database as it was, and so does a failing embedder with `EMBEDDING_PROVIDER=ollama`. In `auto` mode the memories are indexed without vectors and the result carries a `warning`. It also stops if another server changed the memory in the meantime or a note lost its text while the others were being embedded, and keeps date and metadata of relations.
- **Relations in notes are compared with what the note listed before:** A new `vault_note` table remembers the relations of each note when it was last read or written. A line you add creates the relation, a line you remove deletes it, and a relation the note never listed stays. Sync and reindex used to decide this by file dates, so they lost relations added around an export or could not remove them.
- **A formatted note means the same:** Prettier and other formatters change list marks, emphasis and line breaks. Sync no longer loses relations that were written in such a way.
- **The `Stop` hook no longer consolidates:** It runs after every turn; `PreCompact` and `AutoDream` still consolidate.
- **Several servers can sync one vault at the same time:** A memory that one server exported while another was reading the notes looked like a note the user had deleted, and was silently deactivated. Notes are now written in one step where the system allows it, and a memory that was deleted or replaced during a sync no longer comes back. Of several notes with the same id, the latest edit counts.
- **A note that cannot be read is not a deleted note:** While a note is locked, not downloaded or being moved, sync deactivates no memory, removes no relation and leaves the decision to the next run.
- **A note without quoted text makes no empty memory:** Every note with an `id` of its own became a memory, and the next export wrote a second, empty note for it.
- **What you write into a note is kept:** Text below the quote of an exported note was ignored, and the next export erased it. It now becomes part of the memory. If an export has to overwrite a text or a relation that you wrote and no sync has read yet, because the memory changed as well, it keeps the edited note in `.trash/` and says so.
- **Notes can be renamed and moved to folders:** A sync switched off the memory of a note that was moved to a folder, as if the note had been deleted, and a renamed note got a second one beside it and went out of date. Both now stay the note of their memory, and the links in other notes follow the new name. In folders, only exported notes count. Hidden folders, `node_modules` and the notes folders of other projects are not read. Links are not followed either: if notes are missing and there is one, sync says so and keeps the memories.
- **A replaced fact no longer comes back by accident:** Any later edit of a note that did not show the replacement brought the old fact back, next to the new one. That includes the links that Obsidian updates when another note is renamed, and other paragraphs of your own notes. Now only a new text does, or removing the replacement from the note. In your own notes, the same goes for deleted memories.
- **An interrupted first sync loses no relations:** If a sync stops after it stored new notes but before it got to their relations, the next one takes them over.
- **A copied note no longer replaces a fact unnoticed:** A copy has the `id:` of the original, so another fact that you wrote into it replaced the first one. `memory_sync` and `memory_reindex` now keep the original note in `.trash/` and tell you how to make two memories of them.
- **Export no longer wins over an edit in a renamed note:** It used to write a second, newer copy of the memory before the edit was synced. It now waits for the next sync.
- **Ids in notes are validated:** A note can bring its own `id`. Characters that file names cannot hold, such as slashes or the colons of a time, are now encoded in the name of its exported note, so every note stays inside the vault and keeps its id and relations. Such an id used to stop the export of all memories.
- **One bad memory no longer stops an export:** `memory_export`, `memory_sync` and the lifecycle hooks report a memory they cannot write in `errors` and go on with the others. A `type` in the metadata that is not a single line of text no longer breaks the note.
- **The dashboard shows its page again:** The npm package now contains the UI, and on wide screens the filters and buttons no longer cover the title or push the graph out of view.
- **A taken port is reported:** The HTTP daemon and the dashboard printed that they were running although another program held their port. They now say so and exit with an error; `cognitive-memory dashboard --port <n>` uses another port.
- **Sync refuses to deactivate most of a vault:** If more than half of the exported notes are missing, sync reports it and changes nothing, instead of only when all of them are gone.
- **Search finds the first memories without a model (`#171`):** With only a few memories, every word they contain looked common, so a question found its answer in 29% of the cases in English and 10% in Russian. It is now 80% and 69%, as with many memories. The first memories of a new project also no longer rank below global ones that fit less.
- **Search without a model answers long questions, and questions in two languages at once (`#171`):** Every word that a memory lacked counted against it, although no memory contains them all. Of 28 questions with about 30 words, 26 now find their answer instead of 8.
- **`pnpm verify` no longer hides a failed step (`#171`):** A step with more than 1 MB of output was stopped and reported as failed, but the command still ended with exit code 0, so a release would have gone on. When another program read the output, such as in CI, it also ended before the reason of a failure was written.
- **An interrupted upgrade no longer hides memories:** The first start on a database of version 2.0.0 replaces the word index. If the server was stopped before it was filled, the older memories could not be found by their words any more, without a message. The index is now replaced in one transaction, and every start adds memories that are missing from it.
- **The server starts in folders where it cannot write:** It exited if it could not create `memory.sqlite`. Memories and notes now go to `~/.cognitive-memory/` there, as they do in the file system root, unless `MEMORY_DB_PATH` names a file. If the project has a `memory.sqlite` that cannot be opened, for example because another program has locked it, the server still stops and says so.
- **A huge word no longer blocks the server:** The time to split a text into words grew with the square of its longest word. 20,000 letters without a space took up to 10 seconds, and every search that read the memory took as long again.
- **`mode: "vector"` without a model is an error:** With `EMBEDDING_PROVIDER=none`, such a search found nothing and did not say why.
- **Two servers can create the same database at the same moment:** One of them could stop with `database is locked`.
- **The server ends with its editor:** If an editor was closed while its server was still working, for example during a sync, the server could stay and keep one processor core busy until it was killed. A server in HTTP mode stopped answering when the program that read its log was gone.
- **Works without a network:** `npx` asks the npm registry at every start. Without a network it waited for more than a minute, while clients give up after 30 seconds, and the hooks blocked every turn of Claude Code. `setup` and `init` now write `npx -y --prefer-offline`, which starts the installed version at once. To update it, run `setup` again; it also changes the entries that earlier versions wrote. The `Stop` hook runs in the background.
- **`setup` no longer breaks OpenCode:** It wrote an entry in a format that OpenCode rejects, so OpenCode did not start any more, and it did not know the usual config file `~/.config/opencode/opencode.json`. Running `setup` again repairs the entry.
- **`setup` finds more editors:** It skipped an installed editor that had no MCP config file yet, wrote to a file that the Cline CLI does not read, and added a second entry to a Codex config that had one in another notation, which stops Codex from starting.

- **Changing `EMBEDDING_MODEL` no longer mixes or blocks anything:** Vectors now carry the name of their model (table `memory_vector`), and so do cached ones. A new model of the same size used to be compared with the old vectors without a word, and one of another size stopped every global search and store. Search now only uses vectors of the current model, says how many memories still need one, and embeds them in the background; `cognitive-memory embed` does it at once for the project and the global database. Vectors of earlier versions are not reused, because their model is unknown.
- **`pnpm seed` refuses real databases:** It wrote test memories with random vectors into whatever database was configured. It now needs `MEMORY_DB_PATH` and `MEMORY_GLOBAL_DB_PATH` to point to empty ones.
- **Docker keeps the notes and reaches Ollama:** The notes were written into the container and disappeared with every update of it. On Linux, the server could not reach the Ollama of the profile `with-ollama`, so it searched by words only. `docker-compose.yml` now keeps the notes in a volume at `/app/data/memories_export`, which is also the place for a folder of your own, and `DOCKER_OLLAMA_URL` names the address. The README says how to connect an editor.
- **The README no longer asks for a second model:** Nothing uses `llama3.2`.
- **A Node.js that is too old is named:** With Node.js 20, or with 22 before 22.14, the server crashed at the start without a message, and editors only said that it did not start. It now says which version it needs. `setup` and npm warn as well.
- **Starts on Windows on ARM and Alpine Linux:** The extension that compares vectors, `sqlite-vec`, does not exist for them, so the server stopped at the start, even for people who use no model. A function of our own takes its place there. It is about six times slower, but still compares 2,000 memories in less than 0.1 seconds.
- **One repository has one memory:** A session that started in a subfolder or in a linked git worktree found an empty memory, and what it stored in a worktree was deleted with it. When the agent in Claude Code went to a subfolder, the hooks made a second database and a second notes folder there, and left the notes of the project out of date. Hooks of Antigravity, which runs commands in the folder `.agents`, did the same. All of them now use the memory of the main checkout. A `memory.sqlite` that is already in the folder where you start the editor stays in use there. The server now writes to its log which file it uses.

### Security

- **Notes lie beside their database:** If `MEMORY_DB_PATH` named the database, its notes went to the folder where the editor started the server. An editor that starts the servers of all projects in one folder mixed their memories, and with one database for all projects, each of them got a copy of all notes. Each database now has a notes folder of its own beside it, and `memory_sync` says where (`vault_path`). Notes in the old place stay there, but are not read any more, and `memory_sync` names their folder. If you have edited some since the last sync, copy them into the new folder. To keep all notes in the project, name their folder in each call (`vaultPath`). Memories that were mixed before stay mixed.
- **Memories stay out of your commits:** The server creates `memory.sqlite` in the project, and `git add -A` offered it for the next commit, just like the notes in `memories_export/`. The server now adds its database to `.git/info/exclude`, and the notes folder gets its own `.gitignore`, also one that an earlier version made, unless git already tracks notes in it. `init` adds the database to the `.gitignore` of the project. Files that were committed before stay in the repository.
- **Dashboard is local only:** It listened on all interfaces with open CORS and no authentication, exposing all memories to the network and to any website. It now binds to `127.0.0.1`, sends no CORS headers and rejects non-loopback `Host` headers.
- **Dashboard shows memory text as plain text:** The tooltip of a node no longer interprets markup in it.

### Added

- **`setup` helps to choose an embedding model (`#143`):** It says whether search by meaning is on, which command is missing, and which larger models suit the computer. `setup --model <name>` stores a choice for all editors. `EMBEDDING_MODEL` in the `env` of a server still goes first, and nothing is downloaded without you.
- **Models read the prefixes they were trained with (`#143`):** EmbeddingGemma and Giga-Embeddings expect to be told whether a text is a question or a memory, and find less without it. Memories that EmbeddingGemma read without the prefix are embedded again once.
- **Continuous Harness Wave 2 (`#160`):** `pnpm state` prints the branch, build freshness, open PRs and issues in one snapshot and says why when GitHub cannot be read. `pnpm release:check` is the gate before a release. `pnpm deploy:local` updates the local `main` that feeds a live MCP server: it stops while a server is running, backs up the databases with SQLite's online backup first, and prints the way back if a later step fails. Both start the compiled server and store and find a memory over MCP, so a build that cannot open its database does not pass. Added `fast-check` property tests with a fixed seed (`FC_SEED` tries others), the `pr-preflight` skill, and shared Claude Code files (`CLAUDE.md`, `.claude/agents/`, `.claude/skills/`); Claude Code settings and other local state stay ignored.
- **Search in any language (`#171`):** Word search joins the forms of a word by their shared beginning ("datubāzes" finds "datubāzi") and finds words inside Chinese and Japanese sentences. On held-out questions and without an embedding model, it finds 76% of the Russian answers instead of 55%, and about 80% of the Chinese and Japanese ones instead of 6%. Memory texts and Markdown files do not change, and older versions can use the same database.
- **Evals in six languages (`pnpm eval:languages`):** Invented facts and questions in English, Russian, Latvian, German, Chinese and Japanese, searched by words only and with recorded embeddings of `qwen3-embedding` 8B and 0.6B. They include long questions, questions in two languages at once, facts that changed, and notes of several sentences. `pnpm verify` now checks search with real embeddings, without Ollama.
- **Agents are told when to use the memory:** The server sends MCP `instructions` that say when to search and when to save, and `memory_store` describes what is worth saving instead of how it is stored. Before, an agent searched only when a question pointed to the memory, and rarely saved anything unasked.
- **A new Claude Code session starts with the memories for every project:** The `SessionStart` hook prints the active global memories, at most 20 of them and 8,000 characters. If they do not all fit, it cuts some of them and says so. It reads the global database only, so that notes of a cloned repository never reach the agent unasked.
- **`cognitive-memory restore`:** Lists the memories that are off although nobody deleted them, for example because version 2.0.0 let them fade, and switches them on again (`--all`, or by id). It also undoes a deletion that was not a hard one.
- **`cognitive-memory --help` and `--version`:** They started the server, which waited for input and created a database. `--help` after a command no longer runs it.
- **Continuous Harness Wave 1 (`#159`):** Added compact `scripts/verify.mjs` (`pnpm verify` / `pnpm verify:fast`, quiet evals by default with `--verbose`/`EVAL_VERBOSE=1`, strict build-before-test ordering with `REQUIRE_DIST_E2E=1`), deterministic repository invariant tests (`tests/invariants.test.ts`), Husky `commit-msg` / `pre-push` / UI-aware `pre-commit` gates (including non-decreasing `evals/baseline.json` ratchet via `scripts/check-baseline-ratchet.mjs`), pinned `tsx` devDependency replacing unused `ts-node`, parallel Windows CI (`test-windows`) + `npm pack` dry-run checks, release tarball/CLI smoke test with fixed build-before-test ordering, expanded `.github/labeler.yml` coverage, and React `act()` cleanup in `MemoryGraph.test.tsx`.
- **MCP Streamable HTTP Shared Local Daemon (`#135`):** Added `StreamableHTTPServerTransport` (`/mcp` POST/GET/DELETE with per-session `McpServer` lifecycle & `mcp-session-id` header tracking) in `src/server/http.ts` alongside backwards-compatible legacy SSE (`/sse`, `/message`), added `/health` operational endpoint, graceful `SIGINT`/`SIGTERM` session & SQLite shutdown, loopback-default (`127.0.0.1`) + localhost-CORS (`403` on external origins) + mandatory timing-safe Bearer auth on non-loopback hosts, `--http` / `pnpm start:http` CLI support, and updated `Dockerfile` + `docker-compose.yml` with `HEALTHCHECK`.
- **Obsidian Vault Zero-Copy `ref` Drift Bridge (`#141`):** Added deterministic SHA-256 `source_hash` drift detection (`memory_check_refs` MCP tool, `cognitive-memory check-refs` CLI, and optional `checkRefs` on `memory_sync`) for full-file and Markdown `## section` pointers with path-traversal protection, frontmatter `ref_*` property export, optional `--update-hashes` refresh, and verified preservation of `is_active = 0` external URI placeholders across `export`/`sync`/`reindex`.
- **Cross-Tool Deterministic Importers (`#142`):** Added `cognitive-memory import-tool --source claude-code|cursor [--path ...] [--dry-run] [--scope ...] [--profile ...]` parsing Claude Code `MEMORY.md` (+ linked local topic files) and Cursor `.cursor/rules/*.mdc` / `.cursorrules` with zero-copy `metadata.ref` pointers and strict idempotency (0 duplicates on re-run).
- **Multi-IDE `setup` Expansion (`#134`):** Added Cline (`cline_mcp_settings.json` / `~/.cline/mcp_settings.json`) alongside Codex (`~/.codex/config.toml`) and existing IDEs, switched config patching to atomic temp-file-then-rename writes, and added `--dry-run` preview mode.
- **Sync Deletion Ledger ID Normalization (`src/tools/import.ts`):** Fixed bare-UUID vs. `memory:`-prefixed ID matching in `.sync_state.json` deletion tracking so `memory_export` followed by `memory_sync` no longer falsely soft-deletes unmodified active memories.
- **Anti-Smell `cognitive-memory init` & Deterministic Lifecycle Hooks (`#133`):** Replaced verbose `AGENTS.md` checklists with a concise, idempotently managed block (`<!-- cognitive-memory:start/end -->`), refreshed `.agents/skills/memory-auto-capture/SKILL.md` to lean v2.1 single-line YAML frontmatter, added deterministic lifecycle hook scaffolds (`.agents/hooks.json` for Antigravity 2.0 with strict `stdout` JSON contract `{}` / `{"decision":"allow"}` and direct non-`npx` execution, `.claude/settings.json` non-destructive merge, and `.cursor/rules/cognitive-memory.mdc` with `alwaysApply: false`), and wired `cognitive-memory hook <SessionStart|PreCompact|Stop|AutoDream> [--client antigravity] [--stdout-json]` CLI execution.
- **Deterministic Eval Baseline Gate & Track D/E Harness (`evals/baseline.json`):** Committed canonical offline retrieval/dedup/temporal/round-trip floor metrics (`evals/baseline.json`), wired `tests/evals.test.ts` and `evals/run.ts --check-baseline` (`pnpm eval:check`) to fail deterministically on any regression, added **Track D (Round-Trip & Grounding Invariants)** verifying lossless Markdown ↔ SQLite `reindex` with zero-copy `ref` pointers and inactive external placeholders, and documented the **Track E (Dogfooding Regressions)** workflow in `evals/README.md`. (#140)
- **Architecture Decision Records (`docs/adr/`):** Codified key architectural decisions (`0001`–`0005`), including **ADR 0002 (Deterministic-First Engineering)**, **ADR 0004 (Continuous Harness Engineering)**, and **ADR 0005 (Frozen 3D UI & Cross-Tool Focus)**.
- **Open-Source Governance & Deterministic GitHub Automation:** Added structured YAML Issue Forms (`bug_report.yml`, `feature_request.yml`, `eval_regression.yml`, `config.yml`), Pull Request template, `CODEOWNERS`, `CODE_OF_CONDUCT.md`, declarative Labels-as-Code (`.github/labels.json` + `scripts/sync-labels.ts`), and deterministic path-based PR auto-labeling (`.github/labeler.yml` + `.github/workflows/labeler.yml`).

### Changed

- **The default embedding model is `embeddinggemma-2:270m` (`#143`):** It is a download of 0.3 GB instead of 4.7 GB and runs on any computer. On held-out questions in six languages, 97% of the right memories reach the agent, with `qwen3-embedding:8b` 98%. If you have `qwen3-embedding:8b` and not the new one, it stays in use, and no memory is embedded again. See [ADR 0007](docs/adr/0007-small-default-model-and-model-profiles.md).
- **Fewer irrelevant search results (`#171`):** With embeddings, a memory is among the `results` if it is clearly more similar to the query than the other memories are, instead of reaching a fixed similarity that only fitted one model, or sharing a word. With `qwen3-embedding:8b`, 80% of the results for Russian questions are relevant instead of 71%, and 69% for English ones instead of 56%. Without a model, memories that share just one common word with the query are no `results` when others match better. Results carry `relevance` instead of `rrf_score`. See [ADR 0006](docs/adr/0006-relevance-over-background-and-any-language.md).
- **A search also returns the closest memories below the limit:** A note that says several things looks less similar to a question about one of them, so the limit hid many of the right notes. If fewer than three memories fit, the closest others now come along as `weak_matches`, and a `note` asks the agent to read them before it concludes that nothing is stored. With `qwen3-embedding:8b` and invented notes of 230 to 1,490 characters, the right one reaches the agent for 92% of the English questions and 93% of the Russian ones. In version 2.0.0 it was 76% and 35%.
- **`memory_search` asks agents to search again in another language when nothing fits:** Without a model, this finds 82% of the answers stored in the other language instead of 24%.
- **`.env.example` names the default model:** It suggested `nomic-embed-text`, which hardly tells Russian or Chinese texts apart.
- **`memory_search` looks in all memories by default:** `scope` was `local`, so a preference stored for every project stayed hidden unless the agent asked for it. Pass `scope: "local"` to search only the project.
- **FTS5 Porter Stemming, Code-Aware Tokenization & Weighted Metadata (`#149`):** Upgraded `fts_memory` across `main` and `global` schemas to `porter unicode61 remove_diacritics 2` with automatic v2.0 → v2.1 migration/backfill, added `code_tokens` (`camelCase`/`PascalCase`/`snake_case`/`kebab-case`/dotted identifier splitting) and weighted `metadata_text` (`bm25(fts_memory, 1.0, 0.8, 0.5)`) columns, plus a deterministic exact-phrase/proximity tie-breaker boost (`Recall@5` `85.4% → 87.5%`, `Hit@1` `70.8% → 79.2%`, `MRR` `76.2% → 81.0%` offline hybrid; `Lexical Recall@5` `95.8% → 100.0%`).
- **IDF-Weighted Coverage & Default-Threshold Calibration (`#148`):** Replaced uniform term-coverage gating with exact SQLite FTS5 corpus IDF-weighted term coverage (`computeIdfWeightedCoverage`), raising offline Default-Threshold Recall from `60.4%` to `75.0%` in both zero-Ollama `bm25` and `hybrid` (clean & `--noise 60`) while holding `100.0%` Negative Abstention even against adversarial lexical-overlap negative queries.
- **Auto-Dream Zero-LLM Dedup Stem Normalization (`#150`):** Replaced naive suffix regex with deterministic Porter (1980) stemming and expanded conflict guards (ports, URLs/paths, theme/polarity pairs, proper entities), lifting zero-LLM dedup recall from `75.0%` to `100.0%` at `100.0%` precision across expanded `evals/dataset.json` pairs, and ratcheted `evals/baseline.json` floors upward.
- **Dependency Hygiene & Security:** Updated root (`better-sqlite3 13.2.0`, `@biomejs/biome 2.6.8`, `vitest 5.1.1`, `supertest 7.3.2`, `lint-staged 17.6.1`) and `ui/` dependencies (`three 0.187.0`, `jsdom 31.0.1`, `@testing-library/jest-dom 8.0.0`, `@types/node 26.6.6`), pruned stale root `pnpm-lock.yaml` entries resolving the last moderate `minimatch` alert (#144), and removed obsolete GitNexus skills/config leftovers.
- **Contributor & Security Docs:** Updated `CONTRIBUTING.md`, `SECURITY.md` (`2.0.x`), `AGENTS.md` (added Invariant #7 Deterministic-First Engineering), `ROADMAP.md`, and `README.md` to align with `v2.0.0`, Milestones `v2.1.0`/`v2.2.0`, GitHub Discussions, and curated Issue Views.

## [2.0.0] - 2026-11-25

### Added

- **Zero-Ollama SQLite FTS5 (BM25) & Hybrid RRF Retrieval**: Always-on `fts_memory` (`unicode61`) tables + sync triggers across `main` and `global` schemas with automatic backfill for existing DBs. `memory_store` and `memory_search` now work seamlessly offline (`EMBEDDING_PROVIDER=none` or automatic fallback when Ollama is unreachable) and fuse BM25 + optional dense vectors via Reciprocal Rank Fusion (`mode: hybrid | bm25 | vector`). (#129, #130, #137)
- **Markdown-First Canonical Storage & `reindex`**: Added `memory_reindex` MCP tool and `cognitive-memory reindex [vaultPath]` CLI to wipe and rebuild the SQLite FTS5 + optional vector index losslessly from Markdown notes (works completely offline). (#131, #138)
- **Temporal Supersession**: Added `valid_from`, `valid_until`, and `superseded_by` columns, `supersedes` parameter on `memory_store` (creating a `supersedes` edge), and `includeSuperseded` flag on `memory_search` / `memory_export`. Resolves 100% of temporal contradiction evals with 0% stale leak. (#132, #138)
- **Bounded 1–2 Hop CTE Subgraph Retrieval**: Added optional `includeGraph` and `graphDepth` (`1 | 2`) to `memory_search` to return directly connected memories and external `grounded_in` pointers in a single call. (#136, #138)
- **Zero-LLM "Auto Dream" Consolidation**: `memory_consolidate` now works without Ollama using conflict-guarded lexical deduplication (version numbers, opposing polarity, and entity guards) + deterministic merge fallback, while optionally upgrading synthesis via Ollama LLM when online. (#136, #138)
- **Engine Hardening, Profiles & Zero-Copy Grounding**: Added Ollama `AbortSignal` timeouts, O(1) bounded LRU L1 cache (`MAX_CACHE_SIZE = 1000`), single-pass CTE cosine search, schema+profile-scoped exact deduplication, 3-tier memory profiles (`user`, `working`, `agent_core`), Zod-validated zero-copy `ref` pointers, external URI relations (`obsidian://`, `vault://`), Node 24 Dockerfile, and hardened loopback-default SSE transport with timing-safe Bearer auth for remote bind. (#120, #121, co-authored with `@include9it`)
- **Federated Memory**: `memory_search` accepts a `scope` of `local` (default), `global`, or `all`, merging local and global results; `memory_store` accepts `scope` `local` (default) or `global`. Each result and stored record reports its `scope`. (#99, #119)
- **Configuration**: `MEMORY_GLOBAL_DB_PATH` overrides the global DB location (tests isolate both local and global DBs to `:memory:`). (#99, #119)
- **Any Embedding Model**: The vector table is dynamically sized from the configured `EMBEDDING_MODEL`'s output instead of being hardcoded to 4096 dimensions. (#101, #119)
- **Continuous Harness Engineering & Evals**: Added unified `pnpm verify` command and expanded `evals/` with `--mode compare`, `--noise` distractor stress tests, temporal contradiction evals, and zero-LLM Auto-Dream dedup evals. (#103, #122, #137, #138)
- **2026 Research & Architecture Docs**: Published `docs/RESEARCH_2026.md`, `docs/ARCHITECTURE_V2.md`, rewritten `ROADMAP.md` & `README.md`, lean AI-first `AGENTS.md`, and GitHub Wiki. (#128)

### Changed

- **CI/CD & Security Hygiene**: Overhauled `ci.yml` (pnpm cache, `--frozen-lockfile`, Biome, root `tsc`, coverage, eval gate, UI build + tests) and `release.yml` (tag/version parity check + full verification before publish), hardened `auto-create-pr.yml` to draft-only without blind auto-merge, replaced third-party `auto-update-pr.yml` with first-party `actions/github-script`, removed redundant `delete-merged-branch.yml`, removed unused `gitnexus` devDependency, and upgraded `ui/` dependencies (Vitest 5.1.1), reducing Dependabot alerts from 47 to 1 moderate. (#122)
- **Dimension Safety**: Existing databases keep their vector size; using a model with a different size fails with a clear error explaining how to re-embed. (#101, #119)
- **Global Vectors**: Global vector tables are sized dynamically on first global store and preserved across restarts. (#119)
- **Repository Hygiene**: Enforced LF line endings via `.gitattributes`, migrated `biome.json` to 2.5.14, updated `.husky/pre-commit` for Husky v10 compatibility, and kept `pnpm-lock.yaml` as the single lockfile. (#122)

### Fixed

- **MCP Server**: `serverInfo.version` now reports the version from `package.json` instead of a hardcoded `1.0.0`, and stray `console.log` calls were routed to `console.error` for stdio purity. (#100, #121)
- **MCP Tools**: `memory_store` no longer makes false encryption claims or mutates caller metadata objects; external URI placeholders are marked `is_active = 0` so active queries/exports remain unpolluted. (#100, #121)
- **Build & UI Tests**: `pnpm build` emits `dist/` cleanly; UI tests load jest-dom matchers cleanly under Vitest 5. (#100, #102, #122)

## [1.5.6] - 2026-06-15

### Added

- **Graph UX**: Added "Connected Memories" section to `NodeDetailsPanel` to traverse connected nodes directly.
- **Graph UX**: Added empty state overlay ("No matches found") when search or filter returns no results.
- **Graph UX**: Added `Escape` key handler to quickly clear search input.
- **Responsive UI**: Updated layout of UI overlays to dynamically adapt for mobile screens via CSS media queries.

### Fixed

- **CI Pipeline**: Rebuilt `pnpm-lock.yaml` to fix out-of-sync package specifications that blocked the GitHub Actions CI `test` job.

## [1.5.5] - 2026-06-14

### Fixed

- **Test Coverage**: Achieved 100% line test coverage across both the Root CLI/Server backend and the React UI frontend by adding missing fallback routes tests, typing explicit ignores for OS-specific branches, and covering `NodeDetailsPanel` UI branches.
- **TypeScript Artifacts**: Cleaned up the repository by deleting legacy `ai_auto_annotate.js` and `seed-test-data.js` duplicates outputted by TSC without `noEmit`. Migrated `update-changelog.js` and `show_recent_memories.cjs` to TypeScript (`.ts`) running natively with `tsx`, resolving mixed `.js`/`.ts` confusion.

## [1.5.4] - 2026-06-14

### Changed

- **Test Coverage & Configuration**: Achieved ~49% UI coverage and ~86% root test coverage by adding missing edge case tests for `NodeDetailsPanel` and `MemoryGraph`. Modified `vitest.config.ts` to strictly target `tests/**/*.test.ts` avoiding build artifacts, and added `noEmit: true` to `tsconfig.json` to prevent TS compilation leakage into tests.

## [1.5.3] - 2026-06-14

### Fixed

- **UI Bug Fix**: Resolved missing `isGlobal` variable reference in `MemoryGraph.tsx`.
- **Pre-commit Hooks**: Updated `tsc` command in `.husky/pre-commit` to use `tsc -b` for proper project references evaluation.

## [1.5.2] - 2026-06-14

### Added

- **Pre-commit Hooks**: Implemented `husky` and `lint-staged` with automated Biome format/lint, strict TypeScript `tsc --noEmit` checks, and `vitest` suite verification prior to commits.
- **Dynamic Node Color Scaling**: Node colors in the UI graph (`MemoryGraph.tsx`) now dynamically scale hue based on their `val` (importance) using HSL gradients to intuitively display memory significance.

## [1.5.1] - 2026-06-14

### Added

- **UI Test Coverage**: Added `vitest` and `@testing-library/react` to the `ui/` workspace. Implemented rendering and interaction tests for `MemoryGraph.tsx` and `NodeDetailsPanel.tsx` (Iteration 3).
- **Graph UX Counter**: Added a dynamic `Showing X / Y nodes` counter to `MemoryGraph` when filtering data.

### Changed

- **Node Differentiation**: Modified 3D and 2D canvas materials in `MemoryGraph`. Global nodes are now distinctly colored `#f59e0b` (Orange) and Local nodes `#10b981` (Emerald Green) to allow instant visual domain clustering.

## [1.5.0] - 2026-06-14

### Added

- **Web UI Modernization**: Completely overhauled the `/` dashboard UI with responsive glassmorphism (`backdrop-filter`), beautiful 3D glowing spheres (`THREE.MeshPhysicalMaterial`), and a smooth slide-out `NodeDetailsPanel` for inspecting memory contents without clutter.
- **Exploratory Testing Fixes**: Implemented Quick Filters (All, Global, Local) underneath the search bar to instantly isolate domains.
- **Graph UX**: Added keyboard shortcut `Ctrl+K` to focus search, `Escape` to close details panel, and `Enter` to cycle through search matches with an animated camera transition.
- **Developer Experience**: Added inline 'Copy to Clipboard' actions for Node IDs and Text inside the Details panel.
- **Data Synchronization**: Added a 'Refresh' floating action button to seamlessly fetch the latest database state via `/api/graph` without page reloads.
- **Physics Optimization**: Tuned the underlying D3 Engine to drastically repel nodes (`d3Force('charge').strength(-200)`), solving the common 'hairball' dense-graph issue.

## [1.4.0] - 2026-06-14

### Added

- **Federated Memory Architecture**: Implemented global and local memory federation in database interactions.
- **Dashboard Command**: Added `npm run dashboard` to instantly spin up the server and automatically launch the UI dashboard in the user's default browser.
- **Visual Overhaul**: Complete memory graph overhaul using sprite texts, animated camera transitions, and sidebar details panel.

## [1.3.0] - 2026-06-14

### Added

- Implemented `cognitive-memory setup` CLI command for global IDE auto-discovery. It automatically detects Claude Desktop, Cursor, Antigravity, and Windsurf, and injects the MCP server directly into their global `mcp.json` or `mcp_config.json` configurations.

## [1.2.0] - 2026-06-14

### Added

- Implemented `cognitive-memory init` CLI command to automatically inject autonomous memory behavior (`AGENTS.md` and `SKILL.md`) into NPM user repositories.

## [1.1.29] - 2026-06-14

### Fixed

- Fixed the `auto-create-pr` GitHub Action to properly request `contents: write` permissions so it can successfully enable auto-merge on the PRs it creates.

## [1.1.28] - 2026-06-14

### Added

- Added `auto-create-pr.yml` GitHub Action to automatically generate Pull Requests whenever a new branch is pushed to the repository.

## [1.1.27] - 2026-06-14

### Fixed

- Fixed broken Auto-Update PRs GitHub Action workflow by updating the `actions-pr-auto-update` repository owner from `castastrophe` to `allonsy-studio` after a repository transfer.

## [1.1.26] - 2026-06-14

### Added

- **100% Test Coverage**: Achieved complete 100% test coverage across all `src/` and `src/tools/` modules, including all edge cases, SQLite errors, and filesystem failure paths in `import.ts` and `export.ts`.

## [1.1.25] - 2026-06-14

### Fixed

- Fixed GitHub Packages publication pipeline by granting `packages: write` permissions to GitHub Actions.
## [1.1.24] - 2026-06-14

### Fixed

- Fixed GitHub Packages publication pipeline by dynamically configuring package scope.

## [1.1.23] - 2026-06-09

### Added

- **Agent-to-Obsidian Deletion Propagation**: If the AI agent deletes a memory (via `memory_delete` -> `is_active = 0`), the next `memory_sync` will automatically remove the corresponding `.md` file from the Obsidian vault (unless the human modified the file after the agent deleted it, in which case the human's edit wins and the memory is resurrected).
- **Two-Phase Graph Import**: Eliminated `FOREIGN KEY` race conditions by decoupling node insertion from edge linking during Obsidian synchronization.
- **Sync Deletion Ledger**: Deleting a Markdown file in Obsidian now correctly sets `is_active = 0` in SQLite instead of silently re-creating the file on next sync. Uses a lightweight `.sync_state.json` ledger.
- **Frontmatter Identity Binding**: Implemented decoupling of logical IDs from filenames. Users can now freely rename their memory `.md` files in Obsidian without breaking graph integrity, as the agent parses `id: ...` directly from YAML frontmatter.

## [1.1.22] - 2026-06-09

### Added

- Implemented robust bidirectional synchronization between SQLite database and local Markdown vault (`memory_sync` tool).
- Memory files created or updated in Obsidian (or other Markdown editors) sync directly to the AI's core SQLite schema.
- Added extensive test coverage for `import`, `export`, and `sync` orchestrations (`sync.test.ts`, `import.test.ts`).

### Fixed

- Fixed SQLite timestamps parsing inside `import` for incremental file updates.
- Fixed `sqlite-vec` integer limits by correctly casting `rowid` to `BigInt` when replacing embeddings during sync.
- Fixed FOREIGN KEY constraint violations when edge targets were absent during Obsidian Markdown import.

## [1.1.21] - 2026-06-09

### Added

- Fully achieved 100% line-level test coverage across all tool files and database managers.

### Changed

- Configured Vitest to natively track 100% of source files in coverage calculations by enabling \`coverage.all\`.
- Cleaned up residual Cyrillic comments to enforce English-only standardization.

### Fixed

- Fixed Vitest coverage gaps related to rare edge cases in database normalization and metadata parsing.
- Fixed floating point precision issues in \`sqlite-vec\` caching tests.

## [1.1.20] - 2026-06-09

### Added

- Integrated **Biome** as the universal formatter and linter for the project, replacing ESLint/Prettier.
- Added new NPM scripts: `format`, `lint`, and `check` for blazing-fast code quality enforcement.
- Comprehensive test suite for all MCP tools (`cache`, `db`, `clear`, `consolidate`, `delete`, `export`, `graph`, `search`, `store`).
- `test:coverage` command using `@vitest/coverage-v8` to track line-level coverage.
- Split tsconfig to separate `tsconfig.build.json` for compilation, improving IDE module resolution for tests.

### Changed

- Strict `LF` line endings are now enforced globally to prevent cross-platform CRLF git issues.
- Ran project-wide `biome check --write` to auto-format all TypeScript source files, normalize indentation, and remove unused imports.
- Removed deprecated `all` coverage option from Vitest config.

### Fixed

- **CRITICAL**: Fixed major bug in `consolidate.ts` where the deduplication transaction function was defined but never invoked, meaning records were never pruned or decayed.
- **CRITICAL**: Fixed foreign key violation in `delete.ts` where deleting a memory crashed if it had associated edges (sqlite-vec cascade failure). Edges are now properly cleaned up first.
- **CRITICAL**: Fixed state leak in `clear.ts` where `embedding_cache` was not wiped, leading to inconsistent state between tests.
- Fixed hardcoded table name bug in `consolidate.ts` (attempted to query `related` instead of `edges`).

## [1.1.19] - 2026-06-09

### Added

- Added `bin` field to package.json and shebang to `index.js` for direct `npx` execution.
- Added Knowledge Domains (Namespaces) concept to `ROADMAP.md`.
- Added Ko-fi funding badge and GitHub sponsors configuration.
- Set up GitHub Actions CI workflow and Dependabot configuration.

## [1.1.18] - 2026-06-09

### Changed

- Scope npm package to `@cemised` to prevent registry collision.
- Update repository URL to real github handle.

## [1.1.17] - 2026-06-09

### Docs

- Set package authorship to Eduards Čemis.

## [1.1.16] - 2026-06-09

### Docs

- Add generated hero image to README.

## [1.1.15] - 2026-06-09

### Build

- Add npm package metadata and `files` array targeting `dist/` directory.

## [1.1.14] - 2026-06-09

### Added

- Added automated `CHANGELOG.md` updater script mapped to npm `version` lifecycle.

## [1.1.13] - 2026-06-09

### Changed

- Enriched `ROADMAP.md` with detailed architectural explanations for Temporality and Background Daemon.

## [1.1.12] - 2026-06-09

### Changed

- Refactored Obsidian export (`src/tools/export.ts`): Switched to individual Obsidian notes per memory.
- Added explicit Markdown Wikilinks (`[[Memory_ID]]`) mapping database edges to true Obsidian Graph View edges.

## [1.1.11] - 2026-06-09

### Added

- Created `ROADMAP.md` outlining future architectural enhancements (Temporal Graphs, Multi-hop reasoning, Paged Memory, Background Consolidation, Verbatim Episodic Memory).

## [1.1.10] - 2026-06-09

### Added

- Added "Human-Agent Cognitive Symmetry" concept to `README.md` as our absolute unique value proposition.

## [1.1.9] - 2026-06-09

### Changed

- Massively rewrote `README.md` to Enterprise Open Source Standard (added architecture sections, MCP tools reference).

## [1.1.8] - 2026-06-09

### Added

- Optimized GitHub Actions CI pipeline and integrated `SECURITY.md`.

## [1.1.7] - 2026-06-08

### Added

- Formatted repository for Open Source release: added `CONTRIBUTING.md`, Issue Templates, and initial CI workflow.

## [1.1.6] - 2026-06-08

### Changed

- Modified `gitnexus` script in `package.json` to include `--skip-skills` and `--skip-agents-md` flags.

## [1.1.5] - 2026-06-08

### Removed

- Removed `.claude/skills` directory and redundant auto-generated claude skills from repository tracking.

## [1.1.4] - 2026-06-08

### Changed

- Updated `AGENTS.md` and GitNexus rules for better AST synchronization.

## [1.1.3] - 2026-06-08

### Fixed

- Added `pnpm.onlyBuiltDependencies` for `better-sqlite3`, `sqlite-vec`, and `esbuild` to `package.json` to fix native compilation issues.

## [1.1.2] - 2026-06-08

### Changed

- Switched repository license from MIT to Apache-2.0 to provide enterprise patent protection.

## [1.1.1] - 2026-06-08

### Added

- Implemented `vitest` test suite with in-memory SQLite and mocked Ollama responses.

## [1.1.0] - 2026-06-08

### Fixed

- Disabled dangerous JSDoc generation in pre-commit hooks to prevent file corruption.
- Fixed index imports for MCP server.

## [1.0.0] - 2026-06-08

### Added

- Implemented `sqlite-vec` integration for local vector storage, replacing the previous external database architecture.
- Added direct Ollama integration via native `fetch` for embedding generation (`nomic-embed-text`) and text generation (`llama3.2`).
- Created autonomous AI Auto-Documenter in the `pre-commit` hook that automatically generates inline JSDoc and semantic Markdown annotations for all modified `.ts` files prior to commit.
- Added asynchronous GitNexus AST indexing to the `post-commit` hook to continuously update codebase intelligence.
- Introduced bidirectional Obsidian vault synchronization via `src/tools/export.ts`.

### Changed

- Migrated entirely from SurrealDB to `better-sqlite3`.
- Updated all test suites and helper scripts to utilize the new SQLite schemas and logic.
- Optimized tool descriptions in `src/index.ts` to reflect the new architecture and drop references to legacy cloud databases.

### Removed

- Removed legacy SurrealDB connection files and test scripts (`clean_db.js`, `dump_db.js`, `test_connect.js`).
- Removed deprecated daemon scripts (`src/starter.ts`).
- Cleaned up root directory from old chat dumps, python extractors, and legacy debug artifacts.
- Removed redundant `CLAUDE.md` and `CONTEXT_HANDOFF.md` files as `AGENTS.md` acts as the single source of truth for the workspace.
