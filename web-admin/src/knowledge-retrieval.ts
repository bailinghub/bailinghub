import { detectProvider, LLM_PROVIDERS } from './llm-catalog';

export interface ModelChoice {
  name: string;
  kind?: string;
  enabled?: boolean;
  default_model?: string;
  base_url?: string;
}

export type RetrievalMode = 'vector' | 'hybrid';
export interface RerankDraft {
  candidates: 0 | 8 | 20;
  credential: string;
  model: string;
}

export function enabledRankers(credentials: ModelChoice[]): ModelChoice[] {
  return credentials.filter(c => c.kind === 'rerank' && c.enabled === true)
    .map(({ name, kind, enabled, default_model, base_url }) => ({ name, kind, enabled, default_model, base_url }));
}

export function rankerModels(choice?: ModelChoice): string[] {
  if (!choice) return [];
  const provider = LLM_PROVIDERS.find(p => p.id === detectProvider(choice.base_url || ''));
  return [...new Set([choice.default_model?.trim() || '', ...(provider?.rerank || [])].filter(Boolean))];
}

export function readRerank(raw?: unknown): RerankDraft {
  const saved = raw && typeof raw === 'object' ? raw as Record<string, unknown> : undefined;
  // Do not silently enable a malformed, previously inactive ranking configuration on save.
  if (!saved || Object.keys(saved).some(k => !['credential', 'model', 'candidates'].includes(k))
    || (saved.candidates !== 8 && saved.candidates !== 20)
    || typeof saved.credential !== 'string' || !/^[a-z0-9][a-z0-9_-]{1,63}$/.test(saved.credential)
    || typeof saved.model !== 'string' || !validRankerModel(saved.model)) {
    return { candidates: 0, credential: '', model: '' };
  }
  return { candidates: saved.candidates, credential: saved.credential, model: saved.model };
}

export function validRankerModel(model: string, limit = 128): boolean {
  return !!model && Array.from(model).length <= limit && !/[\s\p{Cc}]/u.test(model);
}

// Disabled drafts must not send a previous credential. Never spread credential metadata into a request.
export function serializeRerank(draft: RerankDraft, credentials: ModelChoice[]) {
  if (draft.candidates === 0) return undefined;
  if (draft.candidates !== 8 && draft.candidates !== 20) throw new Error('重排范围请选择前 8 段或前 20 段。');
  const credential = draft.credential;
  const model = draft.model?.trim();
  if (!credentials.some(c => c.name === credential && c.kind === 'rerank' && c.enabled === true)) throw new Error('请选择已启用的重排凭证。');
  if (!model) throw new Error('请填写重排模型。');
  if (!validRankerModel(model)) throw new Error('重排模型名最多 128 个字符，不能含空白或控制字符。');
  return { credential, model, candidates: draft.candidates };
}

export function checkRetrievalLimits(topK: number, minScore: number): void {
  if (!Number.isInteger(topK) || topK < 1 || topK > 20) throw new Error('检索条数请填写 1 到 20 的整数。');
  if (!Number.isFinite(minScore) || minScore < 0 || minScore > 1) throw new Error('向量最低相关度请填写 0 到 1 的数值。');
}

export function comparisonPayload(form: {
  query: string; top_k: number; min_score: number; retrieval: RetrievalMode; rerank: RerankDraft;
}, credentials: ModelChoice[], canRerank: boolean) {
  const query = form.query.trim();
  if (!query || query.length > 2000) throw new Error('请输入 1 到 2000 个字符的检索问题。');
  checkRetrievalLimits(form.top_k, form.min_score);
  if (form.rerank.candidates && !canRerank) throw new Error('重排对比需要知识库写入和模型凭证读取权限。');
  const rerank = serializeRerank(form.rerank, credentials);
  return {
    query, compare: true, top_k: form.top_k, min_score: form.min_score,
    ...(rerank ? { rerank, retrieval: form.retrieval } : {}),
  };
}

export interface KeywordIndex {
  status: 'ready' | 'lazy' | 'empty' | 'disabled' | 'limited';
  chunks: number;
  updated_at?: string;
}

export function keywordState(index?: KeywordIndex): string {
  if (!index) return '暂无状态';
  return {
    ready: '已就绪 · ' + index.chunks + ' 段',
    lazy: '按需构建',
    empty: '暂无片段',
    disabled: '已停用',
    limited: '超出容量',
  }[index.status] || '暂无状态';
}

export interface ComparisonHit {
  doc_id: number;
  seq: number;
  title: string;
  content: string;
  score: number;
  vector_rank?: number;
  keyword_rank?: number;
  keyword_score?: number;
  fusion_score?: number;
  rerank_score?: number;
}

export interface RetrievalPanel {
  hits: ComparisonHit[];
  elapsed_ms: number;
  candidate_count: number;
  rerank_tokens?: number;
  reason?: string;
}

export interface RetrievalComparison {
  vector: RetrievalPanel;
  hybrid: RetrievalPanel;
  rerank?: RetrievalPanel;
  embedding_tokens?: number;
  keyword_index: KeywordIndex;
}

export function checkComparison(value: RetrievalComparison | undefined, withRerank: boolean): RetrievalComparison {
  const panelOk = (panel?: RetrievalPanel) => !!panel && Number.isFinite(panel.elapsed_ms)
    && Number.isInteger(panel.candidate_count) && Array.isArray(panel.hits)
    && panel.hits.every(h => h && Number.isFinite(h.score) && Number.isInteger(h.doc_id)
      && Number.isInteger(h.seq) && typeof h.title === 'string' && typeof h.content === 'string');
  if (!value?.keyword_index || !panelOk(value.vector) || !panelOk(value.hybrid)
    || (withRerank || value.rerank) && !panelOk(value.rerank)) {
    throw new Error('未取得完整的检索对比结果，请检查中枢版本或稍后重试。');
  }
  return value;
}

export function comparisonNotice(reason?: string, reranking = false): string {
  if (!reason) return '';
  const messages: Record<string, string> = {
    keyword_limit: reranking ? '本次关键词索引不可用，已基于向量结果重排。' : '本次关键词索引不可用，已沿用向量结果。',
    credential_unavailable: '重排凭证不可用，已沿用原顺序。',
    timeout: '重排超时，已沿用原顺序。',
    invalid_response: '重排结果无效，已沿用原顺序。',
    failed: '重排服务暂不可用，已沿用原顺序。',
    no_candidates: '没有候选片段，跳过重排。',
    single_candidate: '只有一个候选片段，跳过重排。',
  };
  return messages[reason] ?? '本次检索未完整执行。';
}

export function rankChange(hit: ComparisonHit, index: number, previous?: RetrievalPanel): string {
  if (!previous) return '';
  const before = previous.hits.findIndex(h => h.doc_id === hit.doc_id && h.seq === hit.seq);
  if (before === -1) return '新入选';
  if (before === index) return '';
  return (before > index ? '↑ ' : '↓ ') + Math.abs(before - index);
}
