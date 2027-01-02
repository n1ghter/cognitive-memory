# ADR 0007: A Small Default Embedding Model & What the Server Knows About Models

- **Status:** Accepted
- **Date:** 2027-01-01
- **Related:** [ADR 0006](0006-relevance-over-background-and-any-language.md) (changes its consequence "Few vectors"), [evals/README.md](../../evals/README.md#track-f-languages), `#143`, `#175`

## Context

1. **The default model was too large for most computers.** `qwen3-embedding:8b` is a download of 4.7 GB and takes 6 GB of memory. On four processor cores it needs ten seconds for a memory of 550 tokens, which is as long as the server waits. Without a model, search finds 57% of the answers, and 24% if the question is in another language than the memory.
2. **Some models read a prefix that says what a text is for.** EmbeddingGemma expects one before queries and one before documents, Giga-Embeddings one before queries. The server sent the plain text. On two dialogues of LoCoMo, EmbeddingGemma 2 has the right line among the first ten for 59% of the questions without prefixes and for 68% with them.
3. **The first memories have no background.** With up to three memories, ADR 0006 falls back to a plain similarity of 0.6. EmbeddingGemma 2 gives 0.61 to 0.65 to a question and a memory that have nothing in common, so nearly every question returned every memory.
4. **A low similarity was taken for a broken vector.** Below 0.05, ADR 0006 assumes that a vector does not describe its text. Giga-Embeddings 480M places more than a third of the unrelated Russian texts there.

## Decision

1. **`embeddinggemma-2:270m` is the default.** It is a download of 0.3 GB, under the Apache 2.0 license, in Ollama's own library, and runs on any computer.
2. **Nobody has to download anything after an update.** If Ollama has `qwen3-embedding:8b` and not the new default, a server uses it until it ends, with the vectors it already has. A model that the user has named is never replaced by another one.
3. **Larger models are offered, not chosen.** `setup` names those that suit the computer. `setup --model <name>` stores a choice for all editors in `~/.cognitive-memory/embedding-model.txt`, and `EMBEDDING_MODEL` in the `env` of a server goes before it. Neither `setup` nor the server downloads a model.
4. **What is known about a model stands in one table, `MEASURED_MODELS` in `src/models.ts`:** its prefixes, and its usual background, which is the mean similarity of a question and the memories that do not answer it. Models that are not in the table get the plain text and the rules of ADR 0006.
5. **The usual background only stands in while there is none,** that is, for up to three memories. After that it is measured for every query, as before, because it also depends on the language. A similarity threshold per model stays rejected.
6. **A low similarity of a measured model is a low similarity,** not a broken vector.
7. **The name of a vector's model includes the prefix,** so a version that changes a prefix embeds the memories again and never compares both kinds.

### Alternatives measured

| Alternative | Why not |
| --- | --- |
| `qwen3-embedding:0.6b` as the default | Twice the download of the new default. It finds 80% of the answers instead of 88%, and is silent for 72% of the questions without one instead of 69%. With weak matches, it shows 87% of the longer notes instead of 91% |
| `embeddinggemma:300m` as the default | As good within the margin of error, but under a license with terms of its own, and it reads 2,048 tokens instead of 8,192 |
| Giga-Embeddings 480M as the default | Its files for Ollama are made by users and not by the maker, and Ollama cannot pin them to a revision. It needs nearly twice the download and memory. By the numbers below, it is the better one: it returns less that does not fit, and with weak matches it also shows more of the longer notes |
| Choosing a model by the hardware | Would download several GB without being asked. Where two computers share a database, each would embed all memories for itself |

## Consequences

Answers found in `results` / no `results` without an answer, with the default settings of `memory_search`, on the held-out questions:

| Model | Russian | English | Latvian, German, Chinese, Japanese | Memories in English, questions in Russian, and the reverse | Memory in use |
| --- | --- | --- | --- | --- | --- |
| none | 76% / 60% | 87% / 46% | 76% / 55% | 24% / 97% | |
| `embeddinggemma-2:270m` | 88% / 67% | 96% / 56% | 90% / 55% | 83% / 83% | 0.6 GB |
| `qwen3-embedding:8b` | 92% / 73% | 95% / 63% | 88% / 66% | 88% / 90% | 5.9 GB |
| Giga-Embeddings 480M | 85% / 81% | 92% / 79% | 84% / 77% | 71% / 95% | 1.1 GB |
| Giga-Embeddings 3B | 93% / 79% | 92% / 85% | 85% / 80% | 79% / 97% | 3.2 GB |

- **With the `weak_matches` of ADR 0006, the models differ less.** The right memory reaches the agent for this share of the questions. The longer notes are the 37 in `evals/multilingual/long.json`, with questions in English and Russian:

  | Model | The four groups above | Longer notes, in `results` | Longer notes, with `weak_matches` |
  | --- | --- | --- | --- |
  | none | 61% | 30% | 39% |
  | `embeddinggemma-2:270m` | 97% | 35% | 91% |
  | `qwen3-embedding:8b` | 98% | 59% | 93% |
  | Giga-Embeddings 480M | 98% | 37% | 96% |
  | Giga-Embeddings 3B | 99% | 42% | 99% |

- **First memories:** With one to three memories, the new default finds the answer to 88% to 94% of the tuning questions in Russian and English and is silent for 98% and more of the others. `qwen3-embedding:8b` gains as well: it finds 94% to 99% instead of 85% to 97%.
- **Trade-off:** The new default has `results` for 31% of the questions without an answer, the former one for 24%, and Giga-Embeddings for 14% (480M) and 12% (3B). Those who want fewer such lines can choose another model.
- **Updates:** Vectors of `qwen3-embedding` stay valid. Those of EmbeddingGemma are made again, because version 2.1 made them without a prefix.
- **A new model** needs an entry in the table before `setup` may offer it, and recorded vectors with floors in `evals/baseline.json` unless a smaller one of the same family has them.
- **Not measured:** speed on graphics cards and on Apple Silicon. `setup` only recognizes NVIDIA cards and Apple Silicon, so with other cards it names the small models.

## Verification

- `tests/models.test.ts` checks the prefixes, the choice of the model and the update from version 2.1, `tests/relevance.test.ts` the first memories and low similarities.
- `pnpm verify` runs the questions of all six languages over recorded embeddings of the default, `qwen3-embedding` and Giga-Embeddings 480M (`tests/multilingual.test.ts`) against the floors in `evals/baseline.json`.
- `pnpm eval:languages --split heldout` prints the numbers above, except for Giga-Embeddings 3B, whose vectors are not recorded in the repository. Those of the default come from the file that `ollama pull` downloaded on 2027-01-01 (`111e84992a04`).
