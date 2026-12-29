import { EmbeddingCache } from '../cache.js';
import { DatabaseManager, type MemoryScope, scopeToSchemas, type VectorSchema } from '../db.js';
import {
  buildFtsQuery,
  canOverruleWords,
  computeIdfWeightedCoverage,
  computePhraseProximityBoost,
  estimateBackground,
  extractMetadataSearchText,
  formatFtsTermClause,
  getEmbeddingModel,
  getEmbeddingProvider,
  isEmbeddingDimensionError,
  MIN_COMPARABLE_SIMILARITY,
  normalizeBm25,
  type SearchMode,
  type SimilarityTotals,
  scoreRelevance,
  selectConfidentMatches,
  type WordMatch,
} from '../retrieval.js';
import type { MemoryProfile } from './store.js';

/**
 * Search arguments.
 */
export interface SearchArgs {
  /**
   * The search query string.
   */
  query: string;
  /**
   * Optional limit for the number of results to return. Defaults to 5.
   */
  limit?: number;
  /**
   * How well a memory must fit the query (0.0-1.0). Defaults to 0.6.
   * Set to <= 0 to return unfiltered top-k ranked matches.
   */
  threshold?: number;
  /**
   * Optional database scope to search: `local` (default), `global`, or `all`.
   */
  scope?: MemoryScope;
  /**
   * Optional memory profile filter: `user`, `working`, `agent_core`, or `all` (default).
   */
  profile?: MemoryProfile | 'all';
  /**
   * Retrieval mode: `hybrid` (words + optional embeddings, default), `bm25` (words only, zero Ollama), or `vector` (embeddings only).
   */
  mode?: SearchMode;
  /**
   * Whether to include temporally superseded historical memories (default: false).
   */
  includeSuperseded?: boolean;
  /**
   * Whether to expand a bounded 1-2 hop graph neighborhood around matched results (default: false).
   */
  includeGraph?: boolean;
  /**
   * Hop depth when includeGraph is true (capped at 1 or 2 to prevent transitive noise explosion).
   */
  graphDepth?: 1 | 2;
}

interface CandidateRow {
  key: string;
  schema: VectorSchema;
  rowid: number | bigint;
  id: string;
  text: string;
  metadata: string | null;
  created_at: string;
  importance: number;
  last_accessed_at: string;
  accessed_count: number;
  valid_from?: string | null;
  valid_until?: string | null;
  superseded_by?: string | null;
  vecSimilarity?: number;
  words?: WordMatch;
  relevance?: number;
}

type WordCandidate = CandidateRow & { words: WordMatch };

/**
 * The FTS5 prefix of a word form is looser than the rule in `wordFormMatcher`, so the best ranked
 * rows may all be lookalikes. This limits how many of them a search reads past.
 */
const ROWS_READ_PER_CANDIDATE = 40;

export interface SubgraphEdge {
  source_id: string;
  target_id: string;
  relation_type: string;
  is_external: boolean;
  hop: number;
  scope: 'local' | 'global';
}

export interface SubgraphNeighbor {
  id: string;
  text: string;
  is_external: boolean;
  valid_until: string | null;
  superseded_by: string | null;
  scope: 'local' | 'global';
}

/**
 * Execute a memory search by words (SQLite FTS5 BM25), by meaning (sqlite-vec cosine), or by both
 * in one relevance score (see `scoreRelevance`), with temporal filtering and optional 1-2 hop CTE
 * subgraph expansion.
 */
export async function executeMemorySearch(args: SearchArgs) {
  const {
    query,
    limit = 5,
    threshold = 0.6,
    scope = 'local',
    profile = 'all',
    mode = 'hybrid',
    includeSuperseded = false,
    includeGraph = false,
    graphDepth = 1,
  } = args;

  if (!query || typeof query !== 'string') {
    throw new Error('Invalid input: "query" must be a non-empty string');
  }
  const schemas = scopeToSchemas(scope);
  const db = DatabaseManager.getInstance();
  const candidatePoolSize = Math.max(limit * 4, 25);

  const activeCondition = includeSuperseded
    ? "(m.is_active = 1 OR m.superseded_by IS NOT NULL) AND COALESCE(json_extract(m.metadata, '$.is_external'), 0) != 1"
    : 'm.is_active = 1 AND m.valid_until IS NULL';

  const provider = getEmbeddingProvider();
  const shouldRunBm25 = mode !== 'vector';
  const shouldAttemptVector = mode !== 'bm25' && provider !== 'none';

  // 1. Optional dense embedding pass (gracefully falls back to BM25 when Ollama is offline in auto mode)
  let queryEmbedding: number[] | null = null;
  let fellBackToBm25 = false;

  if (shouldAttemptVector) {
    try {
      queryEmbedding = await EmbeddingCache.getEmbedding(query);
    } catch (err) {
      if (isEmbeddingDimensionError(err) || mode === 'vector' || provider === 'ollama') {
        throw err;
      }
      console.error(
        '[Search] Embedding provider unavailable; falling back to zero-Ollama FTS5 BM25:',
        err instanceof Error ? err.message : String(err)
      );
      queryEmbedding = null;
      fellBackToBm25 = true;
    }
  }

  // 2. Run FTS5 BM25 lexical search across requested schemas with weighted columns & IDF-calibrated coverage
  const { ftsQuery, terms } = shouldRunBm25 ? buildFtsQuery(query) : { ftsQuery: '', terms: [] };
  const bm25Candidates: WordCandidate[] = [];
  let totalActiveDocs = 0;
  const termDocFreqs = new Map<string, number>();

  if (shouldRunBm25 && ftsQuery) {
    // Compute exact corpus document count N and per-term document frequency df(t) via indexed FTS5 lookups
    for (const schema of schemas) {
      const countRow = db
        .prepare(`SELECT COUNT(*) AS n FROM ${schema}.memory m WHERE ${activeCondition}`)
        .get() as { n: number };
      totalActiveDocs += countRow?.n ?? 0;

      const dfStmt = db.prepare(`
        SELECT COUNT(*) AS df
        FROM ${schema}.fts_memory
        JOIN ${schema}.memory m ON ${schema}.fts_memory.rowid = m.rowid
        WHERE fts_memory MATCH ?
          AND ${activeCondition}
      `);
      for (const term of terms) {
        const dfRow = dfStmt.get(formatFtsTermClause(term)) as { df: number } | undefined;
        termDocFreqs.set(term, (termDocFreqs.get(term) ?? 0) + (dfRow?.df ?? 0));
      }
    }

    for (const schema of schemas) {
      const stmt = db.prepare(`
        SELECT
          m.rowid,
          m.id,
          m.text,
          m.metadata,
          m.created_at,
          m.importance,
          m.last_accessed_at,
          m.accessed_count,
          m.valid_from,
          m.valid_until,
          m.superseded_by,
          rank AS raw_bm25
        FROM ${schema}.fts_memory
        JOIN ${schema}.memory m ON ${schema}.fts_memory.rowid = m.rowid
        WHERE fts_memory MATCH ?
          AND rank MATCH 'bm25(1.0, 0.8, 0.5)'
          AND ${activeCondition}
          AND (
            ? = 'all' OR
            (? = 'user' AND (json_extract(m.metadata, '$.profile') = 'user' OR json_extract(m.metadata, '$.profile') IS NULL)) OR
            (json_extract(m.metadata, '$.profile') = ?)
          )
        ORDER BY rank
        LIMIT ?
      `);
      const maxRows = candidatePoolSize * ROWS_READ_PER_CANDIDATE;
      let found = 0;
      for (const r of stmt.iterate(ftsQuery, profile, profile, profile, maxRows) as Iterable<any>) {
        const metaSearchText = extractMetadataSearchText(r.metadata);
        const idfCov = computeIdfWeightedCoverage(
          terms,
          r.text,
          termDocFreqs,
          Math.max(1, totalActiveDocs),
          metaSearchText
        );
        if (idfCov.matchedCount === 0) continue;
        if (++found > candidatePoolSize) break;
        const phraseBoost = computePhraseProximityBoost(terms, r.text, query);
        const bm25Score = Math.min(
          1.0,
          Math.max(normalizeBm25(r.raw_bm25), idfCov.coverage * 0.5) + phraseBoost
        );
        bm25Candidates.push({
          key: `${schema}:${r.id}`,
          schema,
          rowid: r.rowid,
          id: r.id,
          text: r.text,
          metadata: r.metadata,
          created_at: r.created_at,
          importance: r.importance,
          last_accessed_at: r.last_accessed_at,
          accessed_count: r.accessed_count,
          valid_from: r.valid_from ?? null,
          valid_until: r.valid_until ?? null,
          superseded_by: r.superseded_by ?? null,
          words: { ...idfCov, bm25Score },
        });
      }
    }
    bm25Candidates.sort((a, b) => b.words.bm25Score - a.words.bm25Score);
  }

  // 3. Run single-pass CTE vector search across schemas that have a vector table
  const vecCandidates: CandidateRow[] = [];
  let background: number | null = null;
  if (queryEmbedding) {
    const floatArray = new Float32Array(queryEmbedding);
    const totals: SimilarityTotals = { vectors: 0, comparable: 0, sum: 0 };

    for (const schema of schemas) {
      if (DatabaseManager.getVectorDimension(schema) === null) {
        continue;
      }
      DatabaseManager.ensureVectorTable(queryEmbedding.length, schema);
      const stmt = db.prepare(`
        WITH scored AS MATERIALIZED (
          SELECT m.rowid AS memory_rowid, 1.0 - vec_distance_cosine(v.embedding, ?) AS similarity
          FROM ${schema}.memory m
          JOIN ${schema}.vec_memory v ON m.rowid = v.rowid
          WHERE ${activeCondition}
            AND (
              ? = 'all' OR
              (? = 'user' AND (json_extract(m.metadata, '$.profile') = 'user' OR json_extract(m.metadata, '$.profile') IS NULL)) OR
              (json_extract(m.metadata, '$.profile') = ?)
            )
        ),
        totals AS (
          SELECT
            COUNT(*) AS vectors,
            COUNT(*) FILTER (WHERE similarity >= ${MIN_COMPARABLE_SIMILARITY}) AS comparable,
            SUM(similarity) FILTER (WHERE similarity >= ${MIN_COMPARABLE_SIMILARITY}) AS similarity_sum
          FROM scored
        )
        SELECT
          m.rowid,
          m.id,
          m.text,
          m.metadata,
          m.created_at,
          m.importance,
          m.last_accessed_at,
          m.accessed_count,
          m.valid_from,
          m.valid_until,
          m.superseded_by,
          scored.similarity,
          totals.vectors,
          totals.comparable,
          totals.similarity_sum
        FROM scored
        JOIN ${schema}.memory m ON m.rowid = scored.memory_rowid
        CROSS JOIN totals
        ORDER BY scored.similarity DESC, m.rowid
        LIMIT ?
      `);
      const rows = stmt.all(floatArray, profile, profile, profile, candidatePoolSize) as any[];
      totals.vectors += rows[0]?.vectors ?? 0;
      totals.comparable += rows[0]?.comparable ?? 0;
      totals.sum += rows[0]?.similarity_sum ?? 0;
      for (const r of rows) {
        vecCandidates.push({
          key: `${schema}:${r.id}`,
          schema,
          rowid: r.rowid,
          id: r.id,
          text: r.text,
          metadata: r.metadata,
          created_at: r.created_at,
          importance: r.importance,
          last_accessed_at: r.last_accessed_at,
          accessed_count: r.accessed_count,
          valid_from: r.valid_from ?? null,
          valid_until: r.valid_until ?? null,
          superseded_by: r.superseded_by ?? null,
          vecSimilarity: r.similarity ?? undefined,
        });
      }

      // Word matches outside the vector top still have a similarity, and it decides whether they stay
      const inPool = new Set(rows.map((r) => r.rowid));
      const similarityOf = db.prepare(
        `SELECT 1.0 - vec_distance_cosine(embedding, ?) AS similarity FROM ${schema}.vec_memory WHERE rowid = ?`
      );
      for (const candidate of bm25Candidates) {
        if (candidate.schema !== schema || inPool.has(candidate.rowid)) continue;
        const row = similarityOf.get(floatArray, candidate.rowid) as
          | { similarity: number | null }
          | undefined;
        candidate.vecSimilarity = row?.similarity ?? undefined;
      }
    }
    vecCandidates.sort((a, b) => (b.vecSimilarity ?? -1) - (a.vecSimilarity ?? -1));
    background = estimateBackground(
      totals,
      vecCandidates.map((r) => r.vecSimilarity ?? 0)
    );
  }

  // 4. Merge candidates and apply mode-appropriate ranking & thresholding
  const mergedMap = new Map<string, CandidateRow>();
  for (const row of [...vecCandidates, ...bm25Candidates]) {
    mergedMap.set(row.key, { ...mergedMap.get(row.key), ...row });
  }

  const effectiveMode: 'hybrid' | 'bm25' | 'vector' | 'bm25_fallback' =
    mode === 'vector'
      ? 'vector'
      : mode === 'bm25' || provider === 'none'
        ? 'bm25'
        : fellBackToBm25 || vecCandidates.length === 0
          ? fellBackToBm25
            ? 'bm25_fallback'
            : 'bm25'
          : bm25Candidates.length === 0
            ? 'vector'
            : 'hybrid';

  const confidentMatches = selectConfidentMatches(bm25Candidates, {
    queryTermCount: terms.length,
    threshold,
    totalDocs: totalActiveDocs,
  });

  let ranked: CandidateRow[];

  if (effectiveMode === 'hybrid' || effectiveMode === 'vector') {
    const overrulesWords = canOverruleWords(query, getEmbeddingModel());
    const confidentKeys = new Set(confidentMatches.map((row) => row.key));
    ranked = [...mergedMap.values()]
      .flatMap((row) => {
        const { relevance, accepted } = scoreRelevance(
          {
            similarity: row.vecSimilarity,
            background,
            coverage: row.words?.coverage ?? 0,
            lexicalConfident: confidentKeys.has(row.key),
            overrulesWords,
          },
          threshold
        );
        return accepted ? [{ ...row, relevance }] : [];
      })
      .sort((a, b) => b.relevance - a.relevance)
      .slice(0, limit);
  } else {
    ranked = confidentMatches.slice(0, limit);
  }

  // 5. Update last_accessed_at and increment accessed_count per schema
  for (const schema of schemas) {
    const rowids = ranked.filter((r) => r.schema === schema).map((r) => r.rowid);
    if (rowids.length === 0) continue;
    const placeholders = rowids.map(() => '?').join(',');
    try {
      db.prepare(`
        UPDATE ${schema}.memory
        SET last_accessed_at = CURRENT_TIMESTAMP,
            accessed_count = accessed_count + 1
        WHERE rowid IN (${placeholders})
      `).run(...rowids);
    } catch (err: any) {
      console.error('[Search] Failed to update access stats:', err);
    }
  }

  // 6. Optional bounded 1-2 hop recursive CTE subgraph expansion
  let graph: { depth: number; edges: SubgraphEdge[]; neighbors: SubgraphNeighbor[] } | undefined;
  if (includeGraph && ranked.length > 0) {
    const cappedDepth = Math.min(Math.max(Math.trunc(graphDepth), 1), 2);
    const edgeMap = new Map<string, SubgraphEdge>();
    const neighborMap = new Map<string, SubgraphNeighbor>();
    const seedIds = new Set(ranked.map((r) => `${r.schema}:${r.id}`));

    for (const schema of schemas) {
      const schemaSeedIds = ranked.filter((r) => r.schema === schema).map((r) => r.id);
      if (schemaSeedIds.length === 0) continue;
      const placeholders = schemaSeedIds.map(() => '?').join(',');
      const edgeRows = db
        .prepare(`
          WITH RECURSIVE
            seeds(node_id, depth) AS (
              SELECT id, 0 FROM ${schema}.memory WHERE id IN (${placeholders})
              UNION
              SELECT
                CASE WHEN e.source_id = s.node_id THEN e.target_id ELSE e.source_id END,
                s.depth + 1
              FROM seeds s
              JOIN ${schema}.edges e
                ON e.source_id = s.node_id OR e.target_id = s.node_id
              WHERE s.depth < ?
            )
          SELECT DISTINCT
            e.source_id,
            e.target_id,
            e.relation_type,
            COALESCE(e.is_external, 0) AS is_external,
            MIN(s.depth) + 1 AS hop
          FROM seeds s
          JOIN ${schema}.edges e
            ON e.source_id = s.node_id OR e.target_id = s.node_id
          WHERE s.depth < ?
          GROUP BY e.source_id, e.target_id, e.relation_type, e.is_external
          LIMIT 50
        `)
        .all(...schemaSeedIds, cappedDepth, cappedDepth) as any[];

      const touchedNodeIds = new Set<string>();
      for (const e of edgeRows) {
        const edgeKey = `${schema}:${e.source_id}->${e.target_id}:${e.relation_type}`;
        if (!edgeMap.has(edgeKey)) {
          edgeMap.set(edgeKey, {
            source_id: e.source_id,
            target_id: e.target_id,
            relation_type: e.relation_type,
            is_external: e.is_external === 1,
            hop: e.hop,
            scope: schema === 'global' ? 'global' : 'local',
          });
        }
        if (!seedIds.has(`${schema}:${e.source_id}`)) touchedNodeIds.add(e.source_id);
        if (!seedIds.has(`${schema}:${e.target_id}`)) touchedNodeIds.add(e.target_id);
      }

      if (touchedNodeIds.size > 0) {
        const nIds = [...touchedNodeIds];
        const nPlaceholders = nIds.map(() => '?').join(',');
        const neighborRows = db
          .prepare(`
            SELECT id, text, metadata, valid_until, superseded_by
            FROM ${schema}.memory
            WHERE id IN (${nPlaceholders})
          `)
          .all(...nIds) as any[];
        for (const n of neighborRows) {
          let isExt = false;
          try {
            const parsed = JSON.parse(n.metadata || '{}');
            isExt = Boolean(parsed?.is_external);
          } catch {}
          neighborMap.set(`${schema}:${n.id}`, {
            id: n.id,
            text: n.text,
            is_external: isExt,
            valid_until: n.valid_until ?? null,
            superseded_by: n.superseded_by ?? null,
            scope: schema === 'global' ? 'global' : 'local',
          });
        }
      }
    }

    graph = {
      depth: cappedDepth,
      edges: [...edgeMap.values()],
      neighbors: [...neighborMap.values()],
    };
  }

  return {
    success: true,
    retrieval_mode: effectiveMode,
    results: ranked.map((r) => {
      let parsedMetadata: any = {};
      if (r.metadata) {
        try {
          parsedMetadata = JSON.parse(r.metadata);
        } catch (_e) {
          parsedMetadata = r.metadata;
        }
      }
      const primaryScore =
        effectiveMode === 'hybrid'
          ? Math.max(0, Math.min(1, r.relevance ?? 0))
          : effectiveMode === 'vector'
            ? (r.vecSimilarity ?? 0)
            : (r.words?.bm25Score ?? 0);

      return {
        id: r.id,
        text: r.text,
        metadata: parsedMetadata,
        similarity: primaryScore,
        vector_similarity: r.vecSimilarity ?? null,
        bm25_score: r.words?.bm25Score ?? null,
        relevance: r.relevance ?? null,
        importance: r.importance,
        created_at: r.created_at,
        last_accessed_at: r.last_accessed_at,
        accessed_count: r.accessed_count,
        valid_from: r.valid_from ?? null,
        valid_until: r.valid_until ?? null,
        superseded_by: r.superseded_by ?? null,
        scope: r.schema === 'global' ? 'global' : 'local',
      };
    }),
    ...(graph ? { graph } : {}),
  };
}
