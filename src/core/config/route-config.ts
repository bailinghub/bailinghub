import { validateArtifactConfig } from './artifact-config';
import type { AgentSystemInfo, Route, SessionPolicy, TargetKind } from '../contracts/types';
import { validateRouteToolsConfig, type ToolProviderExists } from './tools-config';
import { normalizeTargetConfig, validateTargetConfig } from './target-config';
import { validateBudgetPolicy } from '../runtime/budget-runtime';
import { normalizeAudiencePolicy, validateAudiencePolicy } from '../runtime/identity-runtime';
import { validateKnowledgeScopes, type KnowledgeScope } from './knowledge-scope';

export interface RouteConfigDeps {
  targetExists: (target: string) => boolean | Promise<boolean>;
  targetNeedsProject: (target: string) => boolean;
  toolProviderExists?: ToolProviderExists;
}

export interface RouteConfigDefaults {
  defaultProfile: string;
  defaultTarget?: TargetKind;
}

export type RouteUpsert = Route;

export interface RouteDeliveryConfig {
  type: string;
  url?: string;
  channel?: string;
  to?: string;
  to_field?: string;
  [key: string]: unknown;
}

export interface KnowledgeRanking {
  retrieval?: 'vector' | 'hybrid';
  rerank?: { credential: string; model: string; candidates: 8 | 20 };
}

export const KNOWLEDGE_ANSWER_POLICIES = ['reference', 'preferred', 'strict'] as const;
export type KnowledgeAnswerPolicy = typeof KNOWLEDGE_ANSWER_POLICIES[number];

export interface RouteKnowledgeConfig extends KnowledgeRanking {
  answer_policy?: KnowledgeAnswerPolicy;
  show_citations?: boolean;
  kb_ids: string[];
  scopes?: KnowledgeScope[];
  top_k: number;
  min_score: number;
  inject: 'chunk' | 'doc';
  max_docs: number;
  page_boost: boolean;
  [key: string]: unknown;
}

export interface RouteRetryConfig {
  max: number;
  backoff_ms: number;
}

export interface RouteAgentClientConfig {
  enabled: boolean;
  instructions?: string;
  active_tool_limit: number;
  system_info?: AgentSystemInfo;
}

const SESSION_POLICIES: SessionPolicy[] = ['new', 'fixed', 'per_key', 'passthrough'];
const KNOWLEDGE_INJECT_MODES = ['chunk', 'doc'];

function record(v: unknown): Record<string, unknown> | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : null;
}

function nonEmptyRecord(v: unknown): Record<string, unknown> | undefined {
  const r = record(v);
  return r && Object.keys(r).length ? r : undefined;
}

function cleanString(v: unknown): string | undefined {
  const s = typeof v === 'string' ? v.trim() : '';
  return s || undefined;
}

function intInRange(v: unknown, path: string, min: number, max: number): string | null {
  if (v === undefined) return null;
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) return `${path} 必须是 ${min}..${max} 的整数`;
  return null;
}

function numInRange(v: unknown, path: string, min: number, max: number): string | null {
  if (v === undefined) return null;
  const n = Number(v);
  if (!Number.isFinite(n) || n < min || n > max) return `${path} 必须是 ${min}..${max} 的数字`;
  return null;
}

function boolIfPresent(v: unknown, path: string): string | null {
  return v === undefined || typeof v === 'boolean' ? null : `${path} 必须是布尔值`;
}

function intValue(v: unknown, fallback: number, min: number, max: number): number {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(Math.max(Math.round(n), min), max);
}

function numValue(v: unknown, fallback: number, min: number, max: number): number {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(Math.max(n, min), max);
}

function validateDeliveryConfig(v: unknown): string | null {
  if (v === undefined || v === null) return null;
  const d = record(v);
  if (!d) return 'delivery 必须是对象';
  if (!Object.keys(d).length) return null;
  const type = cleanString(d.type);
  if (!type) return 'delivery.type 必填';
  if (type === 'webhook') {
    if (!cleanString(d.url)) return 'delivery.type=webhook 时 delivery.url 必填';
    return null;
  }
  if (type === 'none') return null;
  if (type === 'channel') {
    if (!cleanString(d.channel)) return 'delivery.type=channel 时 delivery.channel 必填';
    if (!cleanString(d.to) && !cleanString(d.to_field)) return 'delivery.type=channel 时 delivery.to 或 delivery.to_field 至少填一个';
    return null;
  }
  if (!cleanString(d.to) && !cleanString(d.to_field)) return `delivery.type=${type} 时 delivery.to 或 delivery.to_field 至少填一个`;
  return null;
}

/** Only a named administrator-managed credential may receive passages. */
export function validateKnowledgeRanking(k: Record<string, unknown>): string | null {
  if (k.retrieval !== undefined && k.retrieval !== 'vector' && k.retrieval !== 'hybrid') {
    return 'knowledge.retrieval 仅支持 vector / hybrid';
  }
  if (k.rerank === undefined) return null;
  const r = record(k.rerank);
  if (!r || Object.keys(r).some((key) => !['credential', 'model', 'candidates'].includes(key))) {
    return 'knowledge.rerank 仅支持 credential、model 和 candidates';
  }
  if (typeof r.credential !== 'string' || !/^[a-z0-9][a-z0-9_-]{1,63}$/.test(r.credential)) {
    return 'knowledge.rerank.credential 需要重排凭证名';
  }
  if (typeof r.model !== 'string' || !/^[^\s\p{Cc}]{1,128}$/u.test(r.model)) {
    return 'knowledge.rerank.model 需要不含空白的模型名，最多 128 字符';
  }
  return r.candidates === 8 || r.candidates === 20 ? null : 'knowledge.rerank.candidates 仅支持 8 / 20';
}

function knowledgeIds(k: Record<string, unknown>): string[] {
  if (Array.isArray(k.kb_ids)) {
    return k.kb_ids.map(x => x !== null && typeof x === 'object' ? '' : String(x).trim()).filter(Boolean);
  }
  const id = cleanString(k.kb_id);
  return id ? [id] : [];
}

function validateKnowledgeConfig(v: unknown, target: string): string | null {
  if (v === undefined || v === null) return null;
  const k = record(v);
  if (!k) return 'knowledge 必须是对象';
  if (!Object.keys(k).length) return null;
  const kbIds = knowledgeIds(k);
  if (!cleanString(k.kb_id) && !kbIds.length) return 'knowledge.kb_id 或 knowledge.kb_ids 至少填一个';
  if (k.kb_ids !== undefined && (!Array.isArray(k.kb_ids) || !kbIds.length)) return 'knowledge.kb_ids 必须是非空数组';
  if (k.answer_policy !== undefined && !KNOWLEDGE_ANSWER_POLICIES.some(p => p === k.answer_policy)) {
    return 'knowledge.answer_policy 仅支持 reference / preferred / strict';
  }
  if (k.answer_policy === 'strict' && target !== 'llm') return '严格依据需要中枢托管的 llm 目标';
  if (k.show_citations !== undefined && typeof k.show_citations !== 'boolean') return 'knowledge.show_citations 必须是布尔值';
  const scopeError = validateKnowledgeScopes(k.scopes, Array.isArray(k.kb_ids) ? k.kb_ids : kbIds);
  if (scopeError) return scopeError;
  const topKErr = intInRange(k.top_k, 'knowledge.top_k', 1, 20);
  if (topKErr) return topKErr;
  const minScoreErr = numInRange(k.min_score, 'knowledge.min_score', 0, 1);
  if (minScoreErr) return minScoreErr;
  if (k.inject !== undefined && !KNOWLEDGE_INJECT_MODES.includes(String(k.inject))) {
    return `knowledge.inject 仅支持 ${KNOWLEDGE_INJECT_MODES.join(' / ')}`;
  }
  const maxDocsErr = intInRange(k.max_docs, 'knowledge.max_docs', 1, 20);
  if (maxDocsErr) return maxDocsErr;
  return boolIfPresent(k.page_boost, 'knowledge.page_boost') ?? validateKnowledgeRanking(k);
}

function validateRetryConfig(v: unknown): string | null {
  if (v === undefined || v === null) return null;
  const r = record(v);
  if (!r) return 'retry 必须是对象';
  if (!Object.keys(r).length) return null;
  return intInRange(r.max, 'retry.max', 0, 5)
    ?? intInRange(r.backoff_ms, 'retry.backoff_ms', 500, 300_000);
}

function validateMemoryConfig(v: unknown): string | null {
  if (v === undefined || v === null) return null;
  const m = record(v);
  if (!m) return 'memory 必须是对象';
  if (!Object.keys(m).length) return null;
  return intInRange(m.recent_messages, 'memory.recent_messages', 1, 50)
    ?? intInRange(m.recent_budget_chars, 'memory.recent_budget_chars', 200, 40_000)
    ?? intInRange(m.per_message_chars, 'memory.per_message_chars', 50, 12_000)
    ?? boolIfPresent(m.summary_enabled, 'memory.summary_enabled')
    ?? intInRange(m.summary_trigger_chars, 'memory.summary_trigger_chars', 500, 40_000)
    ?? intInRange(m.summary_keep_recent, 'memory.summary_keep_recent', 0, 40)
    ?? intInRange(m.summary_max_chars, 'memory.summary_max_chars', 200, 8000);
}

export function validateAgentSystemInfo(v: unknown): string | null {
  const value = record(v);
  const prefix = 'agent_client.system_info';
  if (!value) return `${prefix} 必须是对象`;
  const fields = ['name', 'summary', 'domains', 'boundaries'];
  if (Object.keys(value).some((key) => !fields.includes(key))) return `${prefix} 包含未声明字段`;
  for (const [key, maximum] of [['name', 120], ['summary', 400]] as const) {
    const text = value[key];
    if (typeof text !== 'string' || !text.trim() || text.length > maximum || /[\u0000-\u001f\u007f]/.test(text)) {
      return `${prefix}.${key} 必须是 1..${maximum} 字符的非空单行字符串，不含控制字符`;
    }
  }
  for (const [key, maximum] of [['domains', 120], ['boundaries', 160]] as const) {
    const items = value[key];
    if (!Array.isArray(items) || items.length > 6 || items.some((item) => typeof item !== 'string' || !item.trim() || item.length > maximum || /[\u0000-\u001f\u007f]/.test(item))) {
      return `${prefix}.${key} 必须是最多 6 项的数组，每项为 1..${maximum} 字符的非空单行字符串，不含控制字符`;
    }
  }
  return null;
}

/** Invalid stored metadata degrades to missing; it never becomes runtime instructions. */
export function routeAgentSystemInfo(route: Pick<Route, 'agent_client'>): AgentSystemInfo | null {
  const value = record(record(route.agent_client)?.system_info);
  if (!value || validateAgentSystemInfo(value)) return null;
  return {
    name: (value.name as string).trim(),
    summary: (value.summary as string).trim(),
    domains: (value.domains as string[]).map((item) => item.trim()),
    boundaries: (value.boundaries as string[]).map((item) => item.trim()),
  };
}

function validateAgentClientConfig(v: unknown): string | null {
  if (v === undefined || v === null) return null;
  const cfg = record(v);
  if (!cfg) return 'agent_client 必须是对象';
  const known = new Set(['enabled', 'instructions', 'active_tool_limit', 'system_info', 'artifact_upload']);
  const unknown = Object.keys(cfg).filter((key) => !known.has(key));
  if (unknown.length) return `agent_client 包含未声明字段: ${unknown.join(',')}`;
  if (cfg.enabled !== undefined && typeof cfg.enabled !== 'boolean') return 'agent_client.enabled 必须是布尔值';
  if (cfg.instructions !== undefined && (typeof cfg.instructions !== 'string' || cfg.instructions.length > 20_000)) {
    return 'agent_client.instructions 必须是最长 20000 字符的字符串';
  }
  return validateArtifactConfig(cfg.artifact_upload) ?? (cfg.system_info === undefined ? null : validateAgentSystemInfo(cfg.system_info))
    ?? intInRange(cfg.active_tool_limit, 'agent_client.active_tool_limit', 1, 12);
}

export async function validateRouteConfig(input: Partial<Route>, deps: RouteConfigDeps, defaults: RouteConfigDefaults): Promise<string | null> {
  const routeKey = cleanString(input.route_key);
  if (!routeKey) return 'route_key 必填';
  if (!/^[a-z0-9][a-z0-9_.:-]{0,127}$/i.test(routeKey)) return 'route_key 仅限字母/数字/点/中划线/下划线/冒号，且最长 128 位';

  const target = cleanString(input.target) ?? defaults.defaultTarget ?? 'llm';
  if (!(await deps.targetExists(target))) return `未知 target: ${target}（先在「调度目标」注册）`;
  if (deps.targetNeedsProject(target) && !cleanString(input.project)) return `target ${target} 需要 project`;

  const targetConfigErr = validateTargetConfig(target, input.target_config);
  if (targetConfigErr) return targetConfigErr;

  const policy = (cleanString(input.session_policy) ?? 'new') as SessionPolicy;
  if (!SESSION_POLICIES.includes(policy)) return `session_policy 仅支持 ${SESSION_POLICIES.join(' / ')}`;
  if (policy === 'fixed' && !cleanString(input.session_fixed_id)) return 'session_policy=fixed 时 session_fixed_id 必填';
  if (policy === 'per_key' && !cleanString(input.session_key_field)) return 'session_policy=per_key 时 session_key_field 必填';

  return validateDeliveryConfig(input.delivery)
    ?? validateKnowledgeConfig(input.knowledge, target)
    ?? validateRetryConfig(input.retry)
    ?? validateMemoryConfig(input.memory)
    ?? validateAgentClientConfig(input.agent_client)
    ?? validateAudiencePolicy(input.audience)
    ?? validateBudgetPolicy(input.budget)
    ?? await validateRouteToolsConfig(input.tools, deps.toolProviderExists);
}

export function normalizeRouteConfig(input: Partial<Route>, defaults: RouteConfigDefaults): RouteUpsert {
  const routeKey = cleanString(input.route_key)!;
  const target = cleanString(input.target) ?? defaults.defaultTarget ?? 'llm';
  const targetConfig = normalizeTargetConfig(target, input.target_config);
  const sessionPolicy = (cleanString(input.session_policy) ?? 'new') as SessionPolicy;
  const tools = nonEmptyRecord(input.tools);
  const agentClient = nonEmptyRecord(input.agent_client);
  const systemInfo = routeAgentSystemInfo(input);
  return {
    route_key: routeKey,
    name: cleanString(input.name) ?? routeKey,
    enabled: input.enabled !== false,
    target,
    target_config: targetConfig,
    project: cleanString(input.project),
    profile: cleanString(input.profile) ?? defaults.defaultProfile,
    permission: cleanString(input.permission),
    session_policy: sessionPolicy,
    session_fixed_id: cleanString(input.session_fixed_id),
    session_key_field: cleanString(input.session_key_field),
    default_callback_url: cleanString(input.default_callback_url),
    delivery: nonEmptyRecord(input.delivery),
    knowledge: nonEmptyRecord(input.knowledge),
    retry: nonEmptyRecord(input.retry),
    tools,
    audience: normalizeAudiencePolicy(input.audience),
    memory: nonEmptyRecord(input.memory),
    agent_client: agentClient ? { ...agentClient, ...(systemInfo ? { system_info: systemInfo } : {}) } as Route['agent_client'] : undefined,
    budget: nonEmptyRecord(input.budget),
    description: input.description,
  };
}

/** 缺省配置兼容既有 tools.agent_direct.enabled；显式 enabled=false 始终关闭。 */
export function routeAgentClientConfig(route: Pick<Route, 'agent_client' | 'tools'>): RouteAgentClientConfig | null {
  const raw = record(route.agent_client);
  const direct = record(record(route.tools)?.agent_direct);
  const enabled = raw?.enabled === false ? false : raw?.enabled === true || direct?.enabled === true;
  if (!enabled) return null;
  const instructions = typeof raw?.instructions === 'string' ? raw.instructions.trim().slice(0, 20_000) : '';
  const systemInfo = routeAgentSystemInfo(route);
  return {
    enabled: true,
    ...(instructions ? { instructions } : {}),
    active_tool_limit: intValue(raw?.active_tool_limit, 8, 1, 12),
    ...(systemInfo ? { system_info: systemInfo } : {}),
  };
}

export function routeDeliveryConfig(v: unknown): RouteDeliveryConfig | null {
  const d = record(v);
  const type = cleanString(d?.type);
  return d && type ? { ...d, type } as RouteDeliveryConfig : null;
}

export function routeKnowledgeConfig(v: unknown): RouteKnowledgeConfig | null {
  const k = record(v);
  if (!k) return null;
  const kbIds = knowledgeIds(k);
  if (!kbIds.length) return null;
  // An invalid historical or out-of-band edit must not enable a new model call.
  const safe = { ...k };
  // Keep malformed historical scopes visible to the planner, never downgrade them to unrestricted.
  // If the original parent IDs themselves were invalid, string coercion cannot make them valid.
  if (Array.isArray(k.scopes) && k.scopes.length && k.kb_ids !== undefined &&
      (!Array.isArray(k.kb_ids) || k.kb_ids.some((id, i) => id !== kbIds[i]))) {
    safe.scopes = null;
  }
  if (validateKnowledgeRanking(k)) {
    delete safe.retrieval;
    delete safe.rerank;
  }
  return {
    ...safe,
    kb_ids: kbIds,
    top_k: intValue(k.top_k, 5, 1, 20),
    min_score: numValue(k.min_score, 0.35, 0, 1),
    inject: k.inject === 'doc' ? 'doc' : 'chunk',
    max_docs: intValue(k.max_docs, 4, 1, 20),
    page_boost: k.page_boost === true,
  } as RouteKnowledgeConfig;
}

export function routeRetryConfig(v: unknown): RouteRetryConfig {
  const r = record(v) ?? {};
  return {
    max: intValue(r.max, 0, 0, 5),
    backoff_ms: intValue(r.backoff_ms, 5000, 500, 300_000),
  };
}

export async function prepareRouteConfig(input: Partial<Route>, deps: RouteConfigDeps, defaults: RouteConfigDefaults): Promise<{ ok: true; route: RouteUpsert } | { ok: false; error: string }> {
  const error = await validateRouteConfig(input, deps, defaults);
  return error ? { ok: false, error } : { ok: true, route: normalizeRouteConfig(input, defaults) };
}
