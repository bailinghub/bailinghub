import { createHash } from 'node:crypto';
import { separatesKnowledgeMemory, knowledgeSourceLabel, type KnowledgeScopePlan } from '../config/knowledge-scope';
import type { KnowledgeRanking, RouteKnowledgeConfig } from '../config/route-config';
import type { KnowledgeRankingStats, KnowledgeSearchOptions, KnowledgeServiceLike } from './knowledge-runtime';

export interface SelectedKnowledge {
  kb_id: string;
  doc_id: number;
  title: string;
  content: string;
  score: number;
  seq?: number;
  revision?: string;
  source_label?: string;
  part?: number;
}

export interface KnowledgeSelection {
  hits: SelectedKnowledge[];
  stats?: KnowledgeRankingStats;
  missing: number[];
}

/** No question text goes into the policy or memory key. Keep labels out of public IDs. */
function fingerprint(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

export function knowledgeDocumentRevision(title: string, content: string): string {
  return fingerprint([title, content]);
}

export function knowledgePolicyKey(cfg: RouteKnowledgeConfig): string {
  const scopes = Array.isArray(cfg.scopes) ? cfg.scopes.map(s => [s?.label, s?.aliases ?? [], s?.kb_ids]) : cfg.scopes;
  return fingerprint([cfg.kb_ids, scopes, cfg.inject, cfg.top_k, cfg.min_score, cfg.max_docs, cfg.page_boost,
    cfg.retrieval ?? 'vector', cfg.rerank?.credential, cfg.rerank?.model, cfg.rerank?.candidates,
    ...(cfg.answer_policy && cfg.answer_policy !== 'reference' ? [cfg.answer_policy] : [])]);
}

export function knowledgeMemoryKey(cfg: RouteKnowledgeConfig, plan: KnowledgeScopePlan): string | undefined {
  if (!separatesKnowledgeMemory(cfg) || !plan.parts.length) return undefined;
  return fingerprint([knowledgePolicyKey(cfg), plan.mode, plan.labels, plan.kb_ids]);
}

/** Copy only known fields. Stored configuration is never executable. */
export function knowledgeOptions(routeKey: string, cfg: KnowledgeRanking): KnowledgeSearchOptions {
  const options: KnowledgeSearchOptions = { routeKey, retrieval: cfg.retrieval, rerank: cfg.rerank };
  if ('kb_ids' in cfg && Array.isArray(cfg.kb_ids)) options.policyKey = knowledgePolicyKey(cfg as RouteKnowledgeConfig);
  return options;
}

/** Rank within each independent query. Never compare raw scores across queries. */
export function mergeKnowledgeParts<T extends { doc_id: number; seq?: number; kb_id?: string }>(groups: T[][], limit: number): T[] {
  const seen = new Set<string>();
  const result: T[] = [];
  const cursors = groups.map(() => 0);
  while (result.length < limit) {
    const before = result.length;
    for (const [i, group] of groups.entries()) {
      while (cursors[i]! < group.length) {
        const item = group[cursors[i]!]!;
        cursors[i] = cursors[i]! + 1;
        const key = JSON.stringify([item.kb_id, item.doc_id, item.seq]);
        if (seen.has(key)) continue;
        seen.add(key);
        result.push(item);
        break;
      }
      if (result.length >= limit) break;
    }
    if (before === result.length) break;
  }
  return result;
}

function combinedStats(stats: KnowledgeRankingStats[], start: number): KnowledgeRankingStats | undefined {
  if (stats.length < 2) return stats[0];
  const sum = (field: 'candidate_count' | 'reranked' | 'failed_bases' | 'embedding_tokens' | 'rerank_tokens') =>
    stats.reduce((n, item) => n + (item[field] ?? 0), 0);
  return {
    retrieval: stats.every(s => s.retrieval === 'hybrid') ? 'hybrid' : 'vector',
    elapsed_ms: Math.round(performance.now() - start),
    candidate_count: sum('candidate_count'), reranked: sum('reranked'), failed_bases: sum('failed_bases'),
    embedding_tokens: stats.every(s => s.embedding_tokens !== undefined) ? sum('embedding_tokens') : undefined,
    rerank_tokens: stats.every(s => s.rerank_tokens !== undefined) ? sum('rerank_tokens') : undefined,
    fallback: stats.find(s => s.fallback)?.fallback,
  };
}

/** Runtime and admin preview share selection, ordering, cap and provenance. */
export async function selectKnowledge(
  service: KnowledgeServiceLike, routeKey: string, cfg: RouteKnowledgeConfig, plan: KnowledgeScopePlan,
  pageHint = '', stillAllowed?: () => Promise<boolean>,
): Promise<KnowledgeSelection> {
  const start = performance.now();
  if (!plan.parts.length) return { hits: [], missing: [] };
  const limit = cfg.inject === 'doc' ? cfg.max_docs : cfg.top_k;
  const groups: SelectedKnowledge[][] = [];
  const stats: KnowledgeRankingStats[] = [];
  for (const [i, part] of plan.parts.entries()) {
    if (!part.kb_ids.length || part.kb_ids.some(id => !cfg.kb_ids.includes(id))) throw new Error('knowledge scope changed');
    const options = knowledgeOptions(routeKey, cfg);
    options.stillAllowed = stillAllowed;
    options.onRanking = s => { stats.push(s); };
    // A page is a retrieval hint, never a selector or permission. Prefer the question when an explicit group is selected.
    const hint = pageHint && plan.mode === 'all' ? '【当前页面】' + pageHint + '\n' : '';
    const query = (hint + part.query).slice(0, 2000);
    const results = cfg.inject === 'doc'
      ? await service.searchDocsMulti(part.kb_ids, query, Math.max(cfg.top_k, 8), cfg.min_score, limit, 8000, options)
      : await service.searchMulti(part.kb_ids, query, limit, cfg.min_score, options);
    const group: SelectedKnowledge[] = [];
    for (const item of results) {
      // Older single-base document providers may omit kb_id. Never infer provenance for multiple bases.
      const id = item.kb_id ?? (part.kb_ids.length === 1 ? part.kb_ids[0] : undefined);
      if (!id || !part.kb_ids.includes(id)) continue;
      const label = knowledgeSourceLabel(cfg, id, part.labels);
      group.push({ ...item, kb_id: id, ...(label ? { source_label: label } : {}),
        ...(plan.parts.length > 1 ? { part: i + 1 } : {}) });
    }
    groups.push(group);
  }
  const hits = mergeKnowledgeParts(groups, limit);
  // A later subquery can outlive an earlier document or authorization.
  if (groups.length > 1 && service.confirmKnowledge) await service.confirmKnowledge(routeKey, cfg, hits);
  if (stillAllowed && !await stillAllowed()) throw new Error('knowledge scope changed');
  const missing = groups.flatMap((_, i) => hits.some(h => (h.part ?? 1) === i + 1) ? [] : [i + 1]);
  return { hits, missing, stats: combinedStats(stats, start) };
}
