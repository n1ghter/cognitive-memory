# ADR 0006: Relevance Over the Query's Background & Word Matching in Any Language

- **Status:** Accepted
- **Date:** 2026-12-29
- **Related:** [ADR 0001](0001-markdown-first-zero-ollama-hybrid-retrieval.md) (replaces its decision 3), [ADR 0004](0004-continuous-harness-and-eval-driven-development.md), [evals/README.md](../../evals/README.md#track-f-languages), PR `#171`

## Context

1. **Word search only worked well in English.** FTS5 joins English word forms and nothing else. Without an embedding model, search found 88% of the answers to English questions, 59% to Russian ones and 6% to Chinese and Japanese ones, where a whole sentence is indexed as one word.
2. **Hybrid search returned too much in every language.** Reciprocal Rank Fusion (RRF) looks at ranks, not at similarity, so one shared word was enough to be returned. With `qwen3-embedding:8b`, 45% of the results for English questions were irrelevant, and two of three questions without an answer still got one.
3. **No similarity threshold fits every model.** Texts that have nothing in common reach a cosine similarity of about 0.2 with one model and 0.7 with another, and the level also differs between languages.

## Decision

1. **Words are forms of one word if they share most of their beginning:** at least three letters and 60% of the longer word (`datubāzes` and `datubāzi`), or 70% for plain ASCII words, where Porter stemming already helps. Text without spaces is matched by pairs of neighbouring characters. The rule needs no stemmer, word list or language detection.
2. **The index stays compatible.** `fts_memory.text` holds the text as written. Forms that SQLite cannot derive go into the existing `code_tokens` column, so an older server can use the same database.
3. **One relevance score replaces RRF.** The background of a query is its mean similarity to the searched memories without the most similar ones. A memory scores how far it rises above that, `(similarity - background) / (1 - background)`, plus up to `0.2` for the query words it contains. It is returned if it scores at least `threshold` (0.6) times as much as the best memory, or as `0.55` if even the best one scores less, so a question without an answer usually returns nothing. A memory that contains every query word only has to reach the background, so `PAY-402` or a port number is still found.
4. **Similarity overrules words only where it can be trusted.** Word matches count as in a search without a model if the vectors are missing, random or from another model, and for queries in other scripts than Latin unless the model is one of those measured to be multilingual.
5. **Without a model, weak matches need support.** A single shared word has to make up a little more of the query, and more again if the memory only contains another form of it. Once a memory matches several words that make up much of the query, memories that share just one minor word are dropped.
6. **Searching again in another language is left to the agent.** The description of `memory_search` asks for it when nothing fits. Texts are not translated, and this record does not decide in which language to store them.

### Alternatives measured

| Alternative | Why not |
| --- | --- |
| Snowball stemmer for each language | On word lists of 18 European languages it joins as many forms (68%), and 88% of its joins are right instead of 83%. It needs a stemmer and a language guess for every memory and query, and does nothing for Chinese and Japanese |
| Trigram index | Cannot see words shorter than three characters: it found 33% of the Chinese answers instead of 73% (tuning questions), and more than doubles the size of the index |
| A similarity threshold per model | Has to be calibrated for every model and language, and fails without notice after a change of model |

## Consequences

Before and after, with the default settings of `memory_search`, on the held-out questions. The rules were chosen on other questions, but these results are not fully independent: decision 5 was also compared on them, and the limits in decisions 3 and 5 were adjusted after the first results were known.

| Questions and memories | Model | Answers found | Relevant among results | Silent without an answer |
| --- | --- | --- | --- | --- |
| Russian | none | 59% → 73% | 65% → 91% | 50% → 69% |
| English | none | 88% → 83% | 53% → 71% | 33% → 50% |
| Latvian, German, Chinese, Japanese | none | 35% → 76% | 73% → 75% | 82% → 57% |
| Russian | `qwen3-embedding:8b` | 78% → 92% | 70% → 86% | 50% → 71% |
| English | `qwen3-embedding:8b` | 94% → 94% | 55% → 84% | 33% → 57% |
| Latvian, German, Chinese, Japanese | `qwen3-embedding:8b` | 75% → 88% | 76% → 79% | 75% → 66% |
| Memories in English, questions in Russian, and the reverse | none | 27% → 24% | 94% → 93% | 95% → 98% |
| The same, asked again in the other language if nothing was found | none | 74% → 78% | 63% → 81% | 42% → 60% |

- **Order:** With `qwen3-embedding:8b`, the first result is right for 95% of the Russian questions (before: 77%) and 96% of the English ones (before: 90%).
- **Trade-offs without a model:** English questions find 5 points less and return far less noise. English questions about Russian memories with English tags find 65% instead of 73%.
- **Trade-off with a model:** An agent loses more by a missed memory than by an extra line, so the limits favour finding. On the tuning questions, a stricter limit (`0.6` instead of `0.55`) keeps `qwen3-embedding:8b` silent for 80% of the Russian questions without an answer instead of 70%, but finds only 69% of the reworded questions instead of 76%. Most of the extra lines are about the same topic as the question.
- **Larger databases:** With 300 unrelated sentences added to the tuning memories, `qwen3-embedding:8b` finds 91% of the Russian answers (before: 84%) and 97% of the English ones (before: 93%). Of its results, 71% and 70% are relevant (before: 54% and 36%). With 1,000 sentences and `qwen3-embedding:0.6b`, the gain is similar.
- **More languages:** With the tuning questions translated into Arabic, Hindi, Korean, Thai and Turkish, search without a model finds 63% to 73% of the answers (before: 40% to 73%). These texts are not part of the evals.
- **Limits of the word rule:** It joins some unrelated words (`contract` and `contrast`) and misses forms whose beginning changes (German `laufen` and `lief`). A search reads past at most 1,000 memories that share only the beginning of a word.
- **Few memories:** With three or fewer comparable vectors there is no background, and the old rule applies: a similarity of at least `threshold`, or a confident word match.
- **Results** carry `relevance` instead of `rrf_score`.

## Verification

- `pnpm verify` runs the questions of all six languages over recorded embeddings (`tests/multilingual.test.ts`) against the floors in `evals/baseline.json`.
- `pnpm eval:languages --split heldout` prints the "after" numbers above.
