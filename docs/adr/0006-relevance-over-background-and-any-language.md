# ADR 0006: Relevance Over the Query's Background & Word Matching in Any Language

- **Status:** Accepted
- **Date:** 2026-12-30, decision 9 added on 2027-01-02
- **Related:** [ADR 0001](0001-markdown-first-zero-ollama-hybrid-retrieval.md) (replaces its decision 3), [ADR 0004](0004-continuous-harness-and-eval-driven-development.md), [evals/README.md](../../evals/README.md#track-f-languages), PR `#171`

## Context

1. **Word search only worked well in English.** FTS5 joins English word forms and nothing else. Without an embedding model, search found 86% of the answers to English questions, 55% to Russian ones and 6% to Chinese and Japanese ones, where a whole sentence is indexed as one word.
2. **Hybrid search returned too much in every language.** Reciprocal Rank Fusion (RRF) looks at ranks, not at similarity, so one shared word was enough to be returned. With `qwen3-embedding:8b`, 44% of the results for English questions were irrelevant, and more than half of the questions without an answer still got one.
3. **No similarity threshold fits every model.** Texts that have nothing in common reach a cosine similarity of about 0.2 with one model and 0.7 with another, and the level also differs between languages.
4. **Word search hardly worked for the first memories.** SQLite's `bm25()` is close to zero in a database with a few rows. If the only memory was the answer, 29% of the English questions found it, and 10% of the Russian ones.
5. **Real memories are longer than the facts of the evals.** Those are single sentences, while agents store notes of several. The limit of decision 3 hid 24% of the right notes from English questions and 42% from Russian ones, although they were among the three closest (`qwen3-embedding:8b`).

## Decision

1. **Words are forms of one word if they share most of their beginning:** at least three letters and 60% of the longer word (`datubāzes` and `datubāzi`), or 70% for plain ASCII words, where Porter stemming already helps. Text without spaces is matched by pairs of neighbouring characters. The rule needs no stemmer, word list or language detection.
2. **The index stays compatible.** `fts_memory.text` holds the text as written. Forms that SQLite cannot derive go into the existing `code_tokens` column, so an older server can use the same database.
3. **One relevance score replaces RRF.** The background of a query is its mean similarity to the searched memories without the most similar ones. A memory scores how far it rises above that, `(similarity - background) / (1 - background)`, plus up to `0.2` for the query words it contains. It is one of the `results` if it scores at least `0.33`, which is `threshold` (0.6) times the score of a typical answer (`0.55`), so a question without an answer usually gets no `results`. The limit does not depend on the best memory, because a query that repeats an old fact would otherwise hide the newer fact that replaced it. A memory that contains every query word only has to reach the background, so `PAY-402` or a port number is still found.
4. **Similarity overrules words only where it can be trusted.** Word matches count as in a search without a model if the vectors are missing, random or from another model, and for queries in other scripts than Latin unless the model is one of those measured to be multilingual.
5. **Without a model, a memory has to cover enough of the query:** 28% of it, or 20% if it shares several words or a rare one. Rare words count for more than common ones, and a word only passes as rare if the memory contains it as written. Once a memory covers much of the query with several words, memories that share just one common word are no `results`. A rare word stays, because it often names the subject of a newer fact.
6. **Only the part of a query that a memory can cover counts.** If a query has at least three words in each of two alphabets, it asks in two languages, and the one that the memory covers better counts. Fewer words are usually names. Of a long question, the ten rarest words count, because hardly any memory contains more of them.
7. **Words are weighed over all searched databases, as if they held at least ten memories.** `bm25()` only picks the candidates. It counts each database alone, so the first memories of a new project would also lose against a filled global memory.
8. **Searching again in another language is left to the agent.** The description of `memory_search` asks for it when nothing fits, and a `note` in such an answer repeats it. Texts are not translated, and this record does not decide in which language to store them.
9. **If fewer than three memories reach the limit, the closest others come along as `weak_matches`,** up to three memories in all. An embedding is a mix of all that a text says, so a fact among others looks less similar to a question about it than it would alone. A `note` asks the agent to read the weak matches before it concludes that nothing is stored, and to ignore them if they are about something else. They do not count as used, `includeGraph` does not start from them, and a text of more than 4,000 characters is cut, which the `note` then says. Without a model, only memories that share a word with the query can come along.

### Alternatives measured

| Alternative | Why not |
| --- | --- |
| Snowball stemmer for each language | On word lists of 18 European languages it joins as many forms (68%), and 88% of its joins are right instead of 83%. It needs a stemmer and a language guess for every memory and query, and does nothing for Chinese and Japanese |
| Trigram index | Cannot see words shorter than three characters: it found 33% of the Chinese answers instead of 73% (tuning questions), and more than doubles the size of the index |
| A similarity threshold per model | Has to be calibrated for every model and language, and fails without notice after a change of model |
| A limit relative to the best memory (60% of its score) | More of the results are relevant (86% instead of 80% for Russian questions with `qwen3-embedding:8b`), but when a query touches a fact that changed, it finds 7 of 30 newer facts instead of 28 |
| A lower limit | With `threshold` 0.3 and `qwen3-embedding:8b`, `results` contain the right note for 92% of the English questions about longer notes and 88% of the Russian ones. But of the results for single facts, only 31% and 27% are relevant then instead of 69% and 80%, and nothing tells the agent which ones fit |
| A limit that falls with the length of a memory | A longer text about one subject stands out as clearly as a sentence. With EmbeddingGemma 2 and paragraphs of Wikinews and Wikivoyage (the Belebele set, not part of the evals), only 55% of the questions without an answer got no `results`, instead of 92% |

## Consequences

Before and after, with the default settings of `memory_search`, on the held-out questions. The rules were chosen on other questions, but these results are not fully independent: decision 5 was also compared on them, and limits in decisions 3 and 5 were adjusted after the first results were known. The long questions and the facts that changed are newer. They were only used to check the finished limits. The table counts `results` only.

| Questions and memories | Model | Answers found | Relevant among results | Silent without an answer |
| --- | --- | --- | --- | --- |
| Russian | none | 55% → 76% | 66% → 80% | 56% → 60% |
| English | none | 86% → 87% | 56% → 58% | 42% → 46% |
| Latvian, German, Chinese, Japanese | none | 35% → 76% | 73% → 74% | 82% → 55% |
| Russian | `qwen3-embedding:8b` | 78% → 92% | 71% → 80% | 56% → 73% |
| English | `qwen3-embedding:8b` | 93% → 95% | 56% → 69% | 42% → 63% |
| Latvian, German, Chinese, Japanese | `qwen3-embedding:8b` | 75% → 88% | 76% → 71% | 75% → 66% |
| Memories in English, questions in Russian, and the reverse | none | 24% → 24% | 94% → 94% | 96% → 97% |
| The same, asked again in the other language if nothing was found | none | 71% → 82% | 65% → 71% | 49% → 53% |
| Questions in Russian and English at once, memories in one of them | none | 53% → 79% | 89% → 71% | 96% → 64% |

With decision 9, the agent gets more of the right memories. For the single facts, they are now in `results` or `weak_matches` for 83% of the Russian and 90% of the English questions without a model, and for 98% of both with `qwen3-embedding:8b`. The notes in `evals/multilingual/long.json` say several things each, in 230 to 1,490 characters. They are in English and were written independently of these rules, but a lower limit was compared on them as well. The right note reaches the agent for:

| Questions | Model | Version 2.0.0 | `results` only | with `weak_matches` |
| --- | --- | --- | --- | --- |
| English | none | 56% | 58% | 69% |
| Russian | none | 5% | 3% | 9% |
| English | `qwen3-embedding:0.6b` | 66% | 63% | 87% |
| Russian | `qwen3-embedding:0.6b` | 14% | 37% | 86% |
| English | `qwen3-embedding:8b` | 76% | 68% | 92% |
| Russian | `qwen3-embedding:8b` | 35% | 51% | 93% |

- **Order:** With `qwen3-embedding:8b`, the first result is right for 95% of the Russian questions (before: 77%) and 96% of the English ones (before: 90%).
- **Facts that changed:** When a query repeats an old fact, or asks about it, `qwen3-embedding:8b` now finds 28 of 30 newer facts in Russian (before: 17) and 29 in English (before: 30). Without a model, it is 13 (before: 12) and 24 (before: 24), because the newer fact often shares no word with the query.
- **Long questions:** Of 28 tuning questions with about 30 words, search without a model finds the answer to 26 (before: 8).
- **First memories:** If the only memory is the answer, search without a model finds it for 80% of the English tuning questions (before: 29%) and 69% of the Russian ones (before: 10%), about as often as among many.
- **Trade-off:** An agent loses more by a missed memory than by an extra line, so the limits favour finding. Most of the extra lines are about the same topic as the question. A question about the single facts gets 1.0 to 1.2 `results` in Russian (before: 0.9 to 1.1) and 1.5 to 1.6 in English (before: 1.7 to 1.8), if it has an answer. With a model, every question now gets at least three memories if that many are stored, also a question without an answer. For the longer notes, that makes 2,000 to 2,400 characters. If several projects share a database, weak matches can be about another project.
- **Larger databases:** With 300 unrelated sentences added to the tuning memories, `qwen3-embedding:8b` finds 92% of the Russian answers (before: 83%) and 98% of the English ones (before: 94%). Of its results, 59% and 50% are relevant (before: 56% and 38%). With 1,000 sentences, `qwen3-embedding:0.6b` finds 84% (before: 66%) and 93% (before: 90%).
- **More languages:** With the tuning questions translated into Arabic, Hindi, Korean, Thai and Turkish, search without a model finds 67% to 73% of the answers (before: 40% to 73%). These texts are not part of the evals.
- **Limits of the word rule:** It joins some unrelated words (`contract` and `contrast`) and misses forms whose beginning changes (German `laufen` and `lief`). Memories that share only the beginning of a word are read past, up to 400,000 characters of text.
- **Few vectors:** With three or fewer comparable vectors there is no background, and the old rule applies: a similarity of at least `threshold`, or a confident word match. The same happens if most similarities are below `0.05`, as with vectors of another model. A few models also place up to half of the unrelated texts that low, so they need a better check before they can be recommended. [ADR 0007](0007-small-default-model-and-model-profiles.md) adds one for models that were measured.
- **Results** carry `relevance` instead of `rrf_score`. Weak matches carry it as well, but no metadata.
- **A small language model used the weak matches.** With the answers of `memory_search` (`qwen3-embedding:8b`), qwen3.5 4B answered 20 of 21 Russian questions about the longer notes, and 13 without the weak matches. Of 20 questions that the notes do not answer, it answered one wrongly with them and none without.
- **Not known yet:** Whether larger agents do the same. One vector for each sentence could lift more notes above the limit. It was not tried, because it needs another index and new embeddings for all memories.

## Verification

- `pnpm verify` runs the questions of all six languages over recorded embeddings (`tests/multilingual.test.ts`) against the floors in `evals/baseline.json`.
- `pnpm eval:languages --split heldout` prints the "after" numbers and those with `weak_matches` above.
