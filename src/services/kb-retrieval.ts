import { knowledgePolicyKey } from '../core/runtime/knowledge-selection';
import { routeKnowledgeConfig, type KnowledgeRanking } from '../core/config/route-config';
import type { KnowledgeRankingStats, KnowledgeSearchOptions } from '../core/runtime/knowledge-runtime';
import { rerankViaApi, RerankRequestError } from '../core/runtime/rerank';
import type { ConfigStoreContract } from '../infrastructure/config/configstore';
import type { KbDocRecord, KnowledgeRepository } from './kb-repository';
import { embedViaApi } from './embedding';
import {
  type IndexRow, KeywordCache, type KeywordStatus, type RankedChunk, type Recall,
  POOL_SIZE, mergeRecall, reorderPrefix, vectorCandidates,
} from './kb-ranking';

interface RetrievalDependencies {
  store: ConfigStoreContract;
  repository: KnowledgeRepository;
  load: (id: string, fresh: boolean) => Promise<IndexRow[]>;
  invalidate: (id: string) => void;
  chunks: (content: string) => string[];
  resolve: (name: string) => Promise<{ base_url: string; api_key: string } | null>;
}

type Reason = 'credential_unavailable' | 'keyword_limit' | 'no_candidates' | 'single_candidate'
  | 'timeout' | 'invalid_response' | 'failed';
interface Panel {
  hits: RankedChunk[];
  elapsed_ms: number;
  candidate_count: number;
  rerank_tokens?: number;
  reason?: Reason;
}

export interface KnowledgeComparison {
  vector: Panel;
  hybrid: Panel;
  rerank?: Panel;
  embedding_tokens?: number;
  keyword_index: KeywordStatus;
}

interface RankResult {
  hits: RankedChunk[];
  reason?: Reason;
  tokens?: number;
  count: number;
}

const elapsed = (start: number) => Math.round((performance.now() - start) * 100) / 100;
type RankConfig = NonNullable<KnowledgeRanking['rerank']>;

export class KnowledgeRetrieval {
  readonly keywords = new KeywordCache();

  constructor(private readonly deps: RetrievalDependencies) {}

  private async recall(kbId: string, query: string, min: number, lexical: boolean, fresh: boolean) {
    const start = performance.now();
    const base = await this.deps.repository.getBase(kbId);
    if (!base?.enabled || base.kb_id !== kbId) throw new Error('knowledge unavailable');
    const cred = await this.deps.resolve(base.credential);
    if (!cred) throw new Error('embedding unavailable');
    let tokens: number | undefined;
    const index = this.deps.load(kbId, fresh);
    const embedding = embedViaApi(cred, base.model, base.dim, [query], {
      requestTimeoutMs: 15_000, onUsage: (n) => { tokens = n; },
    });
    const vector = Promise.all([index, embedding]).then(([rows, [q]]) => {
      const ranked = vectorCandidates(kbId, rows, q!, min);
      return { ranked, ms: elapsed(start), total: rows.length };
    });
    // Both branches see the same immutable snapshot and pay for a single query embedding.
    const words = index.then(async (rows) => {
      if (!lexical || !rows.length) return [];
      const cache = await this.keywords.get(kbId, rows);
      return cache ? cache.search(query, POOL_SIZE) : null;
    });
    const [v, matches] = await Promise.all([vector, words]);
    return { recall: v.ranked.fuse(matches), vectorMs: v.ms, tokens, chunks: v.total };
  }

  private async checkScope(ids: string[], options: KnowledgeSearchOptions): Promise<void> {
    if (options.routeKey) {
      const current = await this.deps.store.routes.get(options.routeKey);
      const config = current?.enabled && routeKnowledgeConfig(current.knowledge);
      if (!config || ids.some((id) => !config.kb_ids.includes(id)) ||
        (options.policyKey !== undefined ? options.policyKey !== knowledgePolicyKey(config) : !!config.scopes?.length) ||
        config.rerank?.credential !== options.rerank?.credential ||
        config.rerank?.model !== options.rerank?.model ||
        config.rerank?.candidates !== options.rerank?.candidates ||
        (config.retrieval ?? 'vector') !== (options.retrieval ?? 'vector')) {
        throw new Error('knowledge scope changed');
      }
    }
    if (options.stillAllowed && !await options.stillAllowed()) throw new Error('knowledge scope changed');
  }

  // An index hit is a locator, never the authority to send a body to a model.
  // Read and validate the exact live passages, including after a failed model call.
  private async verify(hits: RankedChunk[], failed: Set<string>) {
    const repo = this.deps.repository;
    const docs = new Map<number, KbDocRecord>();
    const valid = new Set<RankedChunk>();
    const byKb = new Map<string, RankedChunk[]>();
    for (const h of hits) {
      if (!byKb.has(h.kb_id)) byKb.set(h.kb_id, []);
      byKb.get(h.kb_id)!.push(h);
    }
    for (const [kbId, selected] of byKb) {
      try {
        const ids = [...new Set(selected.map((h) => h.doc_id))];
        const rows = repo.listReadyDocuments ? await repo.listReadyDocuments(kbId, ids)
          : await Promise.all(ids.map((id) => repo.getDoc(id)));
        if (!(await repo.getBase(kbId))?.enabled) { failed.add(kbId); this.deps.invalidate(kbId); continue; }
        const parts = new Map<number, string[]>();
        for (const doc of rows) {
          if (!doc || doc.kb_id !== kbId || doc.status !== 'ready' || !ids.includes(doc.doc_id)) continue;
          parts.set(doc.doc_id, this.deps.chunks(doc.content));
          docs.set(doc.doc_id, doc);
        }
        for (const h of selected) {
          if (docs.get(h.doc_id)?.title === h.title && parts.get(h.doc_id)?.[h.seq] === h.content) valid.add(h);
          else this.deps.invalidate(kbId);
        }
      } catch {
        failed.add(kbId);
        this.deps.invalidate(kbId);
      }
    }
    return { docs, accept: (h: RankedChunk) => valid.has(h) && !failed.has(h.kb_id) };
  }

  private async rank(query: string, pool: RankedChunk[], rank: RankConfig,
    check: () => Promise<void>): Promise<RankResult> {
    const fallback = (reason: Reason): RankResult => ({ hits: pool, reason, count: 0 });
    if (pool.length < 2) return fallback(pool.length ? 'single_candidate' : 'no_candidates');
    const credentials = this.deps.store.credentials;
    const cred = await credentials.get(rank.credential).catch(() => null);
    if (!cred?.enabled || cred.kind !== 'rerank') return fallback('credential_unavailable');
    const input = pool.slice(0, rank.candidates).map((item) => item.title + '\n' + item.content);
    await check();
    try {
      const result = await rerankViaApi(cred, rank.model, query, input, { timeoutMs: 3000 });
      void credentials.touch(rank.credential).catch(() => {});
      return { hits: reorderPrefix(pool, result.scores), tokens: result.tokens, count: input.length };
    } catch (error) {
      return fallback(error instanceof RerankRequestError ? error.kind : 'failed');
    }
  }

  async search(kbIds: string[], query: string, topK: number, minScore: number, options: KnowledgeSearchOptions,
    context: { fresh?: boolean; compare?: boolean } = {}) {
    const ids = [...new Set(kbIds)];
    const start = performance.now();
    const k = Math.max(1, Math.min(topK || 5, POOL_SIZE));
    const text = query.slice(0, 2000);
    const hybrid = options.retrieval === 'hybrid';
    const retrieved: Recall[] = [];
    const failed = new Set<string>();
    let total = 0;
    let tokens: number | undefined = 0;
    let vectorMs = 0;
    for (const id of ids) {
      // Revocation must also stop subsequent query embeddings, even when reranking is disabled.
      if (options.routeKey || options.stillAllowed) await this.checkScope(ids, options);
      try {
        const r = await this.recall(id, text, minScore, hybrid || !!context.compare, !!context.fresh);
        retrieved.push(r.recall);
        total += r.chunks;
        vectorMs += r.vectorMs;
        tokens = r.tokens !== undefined && tokens !== undefined ? tokens + r.tokens : undefined;
      } catch { failed.add(id); }
    }
    const all = mergeRecall(retrieved);
    const selected = hybrid ? all.hybrid : all.vector;
    // Avoid comparing a smaller pool after a stale index hit. The entire merged
    // shortlist is bounded by POOL_SIZE, even across libraries.
    const needed = selected.slice();
    if (context.compare) needed.push(...all.vector.slice(0, k), ...all.hybrid.slice(0, k));
    const verifyStart = performance.now();
    const first = await this.verify([...new Set(needed)], failed);
    vectorMs = Math.round((vectorMs + elapsed(verifyStart)) * 100) / 100;
    const pool = selected.filter(first.accept);
    const recallMs = elapsed(start);
    const check = () => this.checkScope(ids, options);
    const rank = options.rerank ? await this.rank(text, pool, options.rerank, check) : undefined;
    const ordered = (rank?.hits ?? pool).slice(0, k);
    const current = rank && pool.length > 1 ? await this.verify(context.compare ? [...needed, ...ordered] : ordered, failed) : first;
    await check();
    const hits = ordered.filter(current.accept);
    const ms = elapsed(start);
    const reason = hybrid && all.limited ? 'keyword_limit' : undefined;
    const stats: KnowledgeRankingStats = {
      retrieval: hybrid && !all.limited ? 'hybrid' : 'vector', elapsed_ms: ms, failed_bases: failed.size,
      candidate_count: pool.length, embedding_tokens: tokens, rerank_tokens: rank?.tokens,
      reranked: rank?.count ?? 0, fallback: rank?.reason ?? reason,
    };
    options.onRanking?.(stats);
    let comparison: KnowledgeComparison | undefined;
    if (context.compare) {
      if (failed.size || ids.length !== 1) throw new Error('知识库未启用或检索服务不可用，请核对配置后重试');
      const panel = (rows: RankedChunk[], time: number): Panel => ({
        hits: rows.slice(0, k).filter((h) => first.accept(h) && current.accept(h)), elapsed_ms: time, candidate_count: rows.length,
      });
      comparison = {
        vector: panel(all.vector, vectorMs),
        hybrid: { ...panel(all.hybrid, recallMs), reason },
        ...(rank ? { rerank: { hits, elapsed_ms: ms, candidate_count: Math.min(pool.length, options.rerank!.candidates),
          rerank_tokens: rank.tokens, reason: rank.reason ?? (hybrid ? reason : undefined) } } : {}),
        embedding_tokens: tokens,
        keyword_index: this.keywords.status({ kb_id: ids[0]!, enabled: true }, total),
      };
    }
    return { hits, docs: current.docs, comparison,
      truncated: all.truncated || selected.length > k || hits.length < Math.min(k, selected.length),
      status: failed.size ? failed.size < ids.length ? 'partial' as const : 'unavailable' as const : 'ok' as const };
  }
}
