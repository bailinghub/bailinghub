import { createHash } from 'node:crypto';
import type { KbHit } from '../core/runtime/knowledge-runtime';
import type { KbBase } from '../core/contracts/types';
import { buildLexicalIndex, KEYWORD_ROW_LIMIT, type LexicalIndex } from './kb-lexical';
import { dot } from './embedding';

export const POOL_SIZE = 20;
const RRF_OFFSET = 60;
const CACHE_BYTES = 96 * 1024 * 1024;
const CACHE_TTL = 10 * 60_000;

export interface IndexRow {
  id: number;
  doc_id: number;
  seq: number;
  content: string;
  title: string;
  vec: Float32Array;
}

export interface RankedChunk extends KbHit {
  kb_id: string;
  vector_rank?: number;
  keyword_rank?: number;
  keyword_score?: number;
  fusion_score?: number;
  rerank_score?: number;
}

export interface KeywordStatus {
  status: 'ready' | 'lazy' | 'empty' | 'disabled' | 'limited';
  chunks: number;
  updated_at?: string;
}

interface CachedIndex {
  fingerprint: string;
  builtAt: number;
  count: number;
  value: Promise<LexicalIndex | null>;
  weight: number;
}

// Position-based postings may only be reused against the exact same ordered rows.
// The on-demand reader reads fresh rows on every call and never borrows a cached body.
const signatures = new WeakMap<IndexRow[], string>();
function fingerprint(rows: IndexRow[]): string {
  const known = signatures.get(rows);
  if (known) return known;
  const hash = createHash('sha256');
  for (const r of rows) hash.update(JSON.stringify([r.id, r.doc_id, r.seq, r.title, r.content]));
  const signature = hash.digest('hex');
  signatures.set(rows, signature);
  return signature;
}

export class KeywordCache {
  private readonly entries = new Map<string, CachedIndex>();
  private building = 0;
  private bytes = 0;

  invalidate(id: string): void {
    this.bytes -= this.entries.get(id)?.weight ?? 0;
    this.entries.delete(id);
  }

  private live(id: string): CachedIndex | undefined {
    const item = this.entries.get(id);
    if (item?.builtAt && Date.now() - item.builtAt >= CACHE_TTL) {
      this.invalidate(id);
      return undefined;
    }
    return item;
  }

  status(base: Pick<KbBase, 'kb_id' | 'enabled'>, count: number): KeywordStatus {
    if (!base.enabled) return { status: 'disabled', chunks: 0 };
    if (!count) return { status: 'empty', chunks: 0 };
    if (count > KEYWORD_ROW_LIMIT) return { status: 'limited', chunks: 0 };
    const entry = this.live(base.kb_id);
    if (!entry?.builtAt || entry.count !== count) return { status: 'lazy', chunks: 0 };
    return { status: entry.weight ? 'ready' : 'limited', chunks: entry.weight ? count : 0,
      updated_at: new Date(entry.builtAt).toISOString() };
  }

  async get(id: string, rows: IndexRow[]): Promise<LexicalIndex | null> {
    if (rows.length > KEYWORD_ROW_LIMIT) { this.invalidate(id); return null; }
    const key = fingerprint(rows);
    const old = this.live(id);
    if (old?.fingerprint === key) {
      this.entries.delete(id);
      this.entries.set(id, old);
      const index = await old.value;
      return this.entries.get(id) === old ? index : null;
    }
    this.invalidate(id);
    // Do not queue unlimited snapshots during simultaneous cold starts.
    if (this.building >= 2) return null;
    this.building++;
    const entry: CachedIndex = { fingerprint: key, count: rows.length, weight: 0, builtAt: 0,
      value: buildLexicalIndex(rows).catch(() => null) };
    this.entries.set(id, entry);
    try {
      const index = await entry.value;
      if (this.entries.get(id) !== entry) return null;
      entry.weight = index?.weight ?? 0;
      entry.builtAt = Date.now();
      this.bytes += entry.weight;
      for (const [name, item] of this.entries) {
        if (this.bytes <= CACHE_BYTES && this.entries.size <= 64) break;
        if (item.builtAt) this.invalidate(name);
      }
      return index;
    } finally {
      this.building--;
    }
  }
}

export interface Recall {
  vector: RankedChunk[];
  hybrid: RankedChunk[];
  truncated: boolean;
  limited: boolean;
}

// Keep the cosine score on every hit. Neither a rank nor a provider score is a cosine.
export function vectorCandidates(kbId: string, rows: IndexRow[], query: Float32Array, min: number) {
  const scored = rows.map((row, index) => ({ index, score: dot(query, row.vec) }));
  const sorted = scored.filter(({ score }) => Number.isFinite(score) && score >= min)
    .sort((a, b) => b.score - a.score);
  function chunk(i: number): RankedChunk {
    const r = rows[i]!;
    return { kb_id: kbId, doc_id: r.doc_id, seq: r.seq, title: r.title, content: r.content,
      score: Math.round(scored[i]!.score * 1000) / 1000 };
  }
  const head = sorted.slice(0, POOL_SIZE);
  const vector: RankedChunk[] = head.map(({ index }, i) => ({ ...chunk(index), vector_rank: i + 1 }));
  return {
    vector,
    fuse(keywords: Array<{ index: number; score: number }> | null): Recall {
      const truncated = sorted.length > POOL_SIZE;
      if (!keywords) return { vector, hybrid: vector, limited: true, truncated };
      const merged = new Map<number, RankedChunk>();
      for (const [i, item] of head.entries()) {
        merged.set(item.index, { ...vector[i]!, fusion_score: 1 / (RRF_OFFSET + i + 1) });
      }
      for (const [i, { index, score }] of keywords.entries()) {
        if (!Number.isFinite(scored[index]?.score)) continue;
        const hit = merged.get(index) ?? chunk(index);
        hit.keyword_rank = i + 1;
        hit.keyword_score = score;
        hit.fusion_score = (hit.fusion_score ?? 0) + 1 / (RRF_OFFSET + i + 1);
        merged.set(index, hit);
      }
      // Stable ties preserve the vector order, then the keyword order.
      const hybrid = [...merged.values()].sort((a, b) => b.fusion_score! - a.fusion_score!);
      return { vector, hybrid: hybrid.slice(0, POOL_SIZE), limited: false, truncated: truncated || hybrid.length > POOL_SIZE };
    },
  };
}

/** One global candidate budget and at most one rerank call regardless of KB count. */
export function mergeRecall(bases: Recall[]): Recall {
  const vectors = bases.flatMap((b) => b.vector);
  const hybrid = bases.flatMap((b) => b.hybrid);
  const limited = bases.some((b) => b.limited);
  if (bases.length > 1) {
    vectors.sort((a, b) => b.score - a.score);
    if (!limited) hybrid.sort((a, b) => b.fusion_score! - a.fusion_score!);
  }
  return { vector: vectors.slice(0, POOL_SIZE), hybrid: (limited ? vectors : hybrid).slice(0, POOL_SIZE), limited,
    truncated: bases.some((b) => b.truncated) || vectors.length > POOL_SIZE || hybrid.length > POOL_SIZE };
}

export function reorderPrefix(hits: RankedChunk[], scores: number[]): RankedChunk[] {
  const prefix = scores.map((score, i) => ({ ...hits[i]!, rerank_score: score }));
  prefix.sort((a, b) => b.rerank_score - a.rerank_score);
  return [...prefix, ...hits.slice(scores.length)];
}
