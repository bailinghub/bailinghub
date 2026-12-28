import { validateKnowledgeScopes, type KnowledgeScope } from '../../src/core/config/knowledge-scope';

export interface ScopeDraft extends KnowledgeScope {
  id: number;
  aliases: string[];
}

export interface BaseChoice {
  kb_id: string;
  name?: string;
}

let nextId = 0;
export const newScope = (): ScopeDraft => ({ id: ++nextId, label: '', aliases: [], kb_ids: [] });

const stringList = (value: unknown): value is string[] => Array.isArray(value) && value.every(v => typeof v === 'string');
const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

// An unsupported shape must not become an empty list and broaden the next retrieval on an unrelated edit.
export function readScopes(raw?: unknown): ScopeDraft[] | null {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) return null;
  const groups: ScopeDraft[] = [];
  for (const group of raw) {
    if (!record(group) || typeof group.label !== 'string' || !stringList(group.kb_ids)
      || (group.aliases !== undefined && !stringList(group.aliases))
      || Object.keys(group).some(k => !['label', 'aliases', 'kb_ids'].includes(k))) return null;
    groups.push({ ...newScope(), label: group.label, aliases: [...(group.aliases ?? [])], kb_ids: [...group.kb_ids] });
  }
  return groups;
}

function normalName(value: string): string {
  return value.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLowerCase();
}

export function serializeScopes(groups: ScopeDraft[] | null, selected: string[]): KnowledgeScope[] | undefined {
  if (groups === null) throw new Error('原知识范围格式不受支持，无法安全保存。请核对原配置。');
  if (!groups.length) return undefined;
  if (groups.length > 16) throw new Error('一条路由最多配置 16 个知识范围。');
  const names = new Map<string, number>();
  return groups.map((group, index) => {
    const title = '第 ' + (index + 1) + ' 组';
    if (!group.kb_ids.length) throw new Error(title + '请至少选择一个知识库。');
    const missing = group.kb_ids.filter(id => !selected.includes(id));
    if (missing.length) throw new Error(title + '仍引用已取消选择的知识库 ' + missing.join('、') + '。请恢复选择或手动调整范围。');
    if (new Set(group.kb_ids).size !== group.kb_ids.length) throw new Error(title + '重复选择了同一个知识库。');
    if (group.aliases.length > 16) throw new Error(title + '最多填写 16 个别名。');
    const name = group.label.trim();
    const terms = group.aliases.map(alias => alias.trim());
    const issue = validateKnowledgeScopes([{ label: name, aliases: terms, kb_ids: group.kb_ids }], selected);
    if (issue) throw new Error(issue.replace('knowledge.scopes[0]', title)
      .replace('.label', '的名称').replace('.aliases', '的别名').replace('.kb_ids', '的知识库'));
    const aliases: string[] = [];
    for (const [position, term] of [name, ...terms].entries()) {
      const key = normalName(term);
      const owner = names.get(key);
      if (owner !== undefined) {
        if (owner !== index) throw new Error(title + '的“' + term.trim() + '”与第 ' + (owner + 1) + ' 组的名称或别名重复。');
        continue;
      }
      names.set(key, index);
      if (position) aliases.push(term);
    }
    return { label: name, kb_ids: [...group.kb_ids], ...(aliases.length ? { aliases } : {}) };
  });
}

export interface SavedKnowledgeRoute {
  hosted?: boolean;
  key: string;
  name: string;
  ids: string[];
  labels: string[];
  rerank: boolean;
  hybrid: boolean;
  inject: 'doc' | 'chunk';
}

// The preview selector only needs public configuration labels and the saved route key.
export function savedKnowledgeRoute(row: unknown): SavedKnowledgeRoute | undefined {
  if (!record(row) || row.enabled !== true || typeof row.route_key !== 'string' || !row.route_key || !record(row.knowledge)) return;
  const k = row.knowledge;
  const ids = stringList(k.kb_ids) ? k.kb_ids.filter(Boolean) : typeof k.kb_id === 'string' && k.kb_id ? [k.kb_id] : [];
  if (!ids.length) return;
  const labels = Array.isArray(k.scopes) ? k.scopes.flatMap(s => record(s) && typeof s.label === 'string' ? [s.label] : []) : [];
  return { key: row.route_key, name: typeof row.name === 'string' ? row.name : '', ids, labels,
    ...(row.target === 'llm' ? { hosted: true } : {}), rerank: !!k.rerank, hybrid: k.retrieval === 'hybrid', inject: k.inject === 'doc' ? 'doc' : 'chunk' };
}

export function routePreviewPayload(route: SavedKnowledgeRoute | undefined, input: string, allowRerank: boolean) {
  if (!route) throw new Error('请选择已启用并绑定知识库的路由。');
  if (route.rerank && !allowRerank) throw new Error('该路由启用了重排，试查需要知识库写入和模型凭证读取权限。');
  const query = input.trim();
  if (!query || query.length > 2000) throw new Error('请输入 1 到 2000 个字符的问题。');
  return { route_key: route.key, query };
}

export const scopeModes = {
  all: '未限定范围，合查路由绑定的全部知识库',
  single: '命中一个范围，只查该组知识库',
  union: '同一问题命中多个范围，合并相关知识库',
  split: '问题可拆分，各子问分别检索',
  clarify: '范围不明确，需要先向用户确认',
  invalid: '范围配置无效，请检查已保存的路由',
};

interface ScopePart {
  query: string;
  labels: string[];
  kb_ids: string[];
}
interface SourceHit {
  seq: number;
  doc_id: number;
  title: string;
  score: number;
  snippet: string;
  kb_id: string;
  source_label?: string;
  part?: number;
}
export interface ScopePanel {
  hits: SourceHit[];
  elapsed_ms: number;
  reranked: number;
  failed_bases: number;
  fallback?: string;
  embedding_tokens?: number;
  rerank_tokens?: number;
}
export interface RouteComparison {
  route_key: string;
  inject: 'doc' | 'chunk';
  mode: keyof typeof scopeModes;
  labels: string[];
  kb_ids: string[];
  excluded_kb_ids: string[];
  parts: ScopePart[];
  baseline: ScopePanel;
  scoped: ScopePanel;
  reused: boolean;
}

function validPanel(panel: ScopePanel, parts: number): boolean {
  return !!panel && Number.isFinite(panel.elapsed_ms) && Number.isInteger(panel.reranked)
    && Number.isInteger(panel.failed_bases) && Array.isArray(panel.hits)
    && panel.hits.every((hit, i) => hit && hit.seq === i + 1 && Number.isInteger(hit.doc_id)
      && typeof hit.title === 'string' && typeof hit.snippet === 'string' && typeof hit.kb_id === 'string'
      && Number.isFinite(hit.score) && (hit.source_label === undefined || typeof hit.source_label === 'string')
      && (hit.part === undefined || (Number.isInteger(hit.part) && hit.part >= 1 && hit.part <= parts)));
}

export function checkRouteComparison(result: RouteComparison | undefined, key: string): RouteComparison {
  if (!result || result.route_key !== key || (result.inject !== 'doc' && result.inject !== 'chunk')
    || !Object.hasOwn(scopeModes, result.mode) || !stringList(result.labels) || !stringList(result.kb_ids)
    || !stringList(result.excluded_kb_ids) || typeof result.reused !== 'boolean' || !Array.isArray(result.parts)
    || result.parts.some(p => !p || typeof p.query !== 'string' || !stringList(p.kb_ids) || !stringList(p.labels))
    || !validPanel(result.baseline, result.parts.length) || !validPanel(result.scoped, result.parts.length)
    || result.scoped.hits.some(h => !result.kb_ids.includes(h.kb_id) || result.excluded_kb_ids.includes(h.kb_id)
      || (h.part !== undefined && !result.parts[h.part - 1]?.kb_ids.includes(h.kb_id)))) {
    throw new Error('未取得完整的路由试查结果，请重新试查或检查中枢版本。');
  }
  return result;
}

export const answerPolicies = { reference: '辅助参考', preferred: '优先依据', strict: '严格依据' } as const;
export type AnswerPolicy = keyof typeof answerPolicies;
export function readAnswerPolicy(value: unknown): AnswerPolicy {
  return value === 'preferred' || value === 'strict' ? value : 'reference';
}

export interface AnswerPanel {
  local_clarification?: boolean;
  policy: AnswerPolicy;
  ok: boolean;
  elapsed_ms: number;
  text?: string;
  model?: string;
  tokens?: number;
  cost_usd?: number;
  cited?: number[];
  invalid?: number[];
  accepted?: number;
  rejected?: number;
  gap?: string;
}
export interface AnswerComparison {
  route_key: string;
  saved_policy: AnswerPolicy;
  mode: keyof typeof scopeModes;
  labels: string[];
  kb_ids: string[];
  parts: ScopePart[];
  scoped: ScopePanel;
  answers: AnswerPanel[];
  answer_ms: number;
}

export function checkAnswerComparison(value: AnswerComparison | undefined, key: string): AnswerComparison {
  const policies = Object.keys(answerPolicies);
  if (!value || value.route_key !== key || !policies.includes(value.saved_policy)
    || !Object.hasOwn(scopeModes, value.mode) || !stringList(value.kb_ids) || !stringList(value.labels)
    || !Array.isArray(value.parts) || !validPanel(value.scoped, value.parts.length)
    || value.scoped.hits.some(h => !value.kb_ids.includes(h.kb_id)) || !Number.isFinite(value.answer_ms)
    || !Array.isArray(value.answers) || value.answers.length !== policies.length
    || value.answers.some((a, i) => !a || a.policy !== policies[i] || !Number.isFinite(a.elapsed_ms)
      || typeof a.ok !== 'boolean' || (a.ok && (typeof a.text !== 'string' || !Array.isArray(a.cited)
        || a.cited.some(n => !Number.isInteger(n) || n < 1 || n > value.scoped.hits.length)
        || !Array.isArray(a.invalid) || a.invalid.some(n => !Number.isInteger(n)))))) {
    throw new Error('回答对比结果与当前路由或资料不一致，请重新试查。');
  }
  return value;
}
