import { createHash } from 'node:crypto';
import { AGENT_TOOL_CATALOG_SCHEMA, AgentToolApiError, listAgentToolsFor, resolveAgentRouteFor, searchAgentToolsFor, type AgentToolAuthContext, type AgentToolCatalog } from './agent-tool-invocations';
import {
  agentKnowledgeRevision, agentKnowledgeScoped, agentKnowledgeTitle, assertKnowledgeTurnRevision, inlineKnowledgeGuard, prepareAgentKnowledgeFor,
} from './agent-knowledge';
import type { ToolProxyDeps } from './tool-proxy';
import { routeAgentClientConfig, routeKnowledgeConfig, type RouteKnowledgeConfig } from '../core/config/route-config';
import { planKnowledgeScope, type KnowledgeScopePlan } from '../core/config/knowledge-scope';
import { answerInstructions } from '../core/runtime/knowledge-answer';
import { neutralizeKnowledgeMarkers } from '../core/runtime/knowledge-citations';
import { knowledgeMemoryKey, selectKnowledge } from '../core/runtime/knowledge-selection';
import { resolveMemoryConfig } from '../core/runtime/memory';
import { projectAgentExecutionMemory } from '../core/runtime/agent-execution-memory';
import { agentDirectToolsConfig, maxToolCalls } from '../core/config/tools-config';
import type { Route } from '../core/contracts/types';
import type { KbService } from '../services/kb';
import type { RuntimeStateStore } from '../core/state/state-contracts';
import { AgentClientRuntimeConflictError, type AgentClientRunRecord } from '../infrastructure/config/config-agent-client-runtime-repository';
import { admitAgentTaskTurnFor, bindingForTask, parseAgentTaskBinding, resolveAgentTaskRunFor, assertAgentLegacyTaskAllowedFor } from './agent-task-control';
import { assertTaskCanDispatch } from '../core/runtime/agent-task-control';

export const AGENT_RUNTIME_PROFILE_SCHEMA = 'bailing.agent-runtime-profile.v1';
export const AGENT_TURN_CONTEXT_SCHEMA = 'bailing.agent-turn-context.v1';
export const AGENT_WORKSPACES_SCHEMA = 'bailing.agent-workspaces.v1';
export const AGENT_RUN_COMPLETION_SCHEMA = 'bailing.agent-run-completion.v1';

export interface AgentClientRuntimeDeps {
  toolProxyDeps: ToolProxyDeps;
  kbService: KbService | null;
  stateStore: RuntimeStateStore;
}

export interface AgentTurnInput {
  client_conversation_id: string;
  client_turn_id: string;
  user_message_id: string;
  user_input: string;
  page_context?: Record<string, unknown>;
  renderers?: string[];
  task_binding?: unknown;
  /** Explicit client protocol opt-in; absent keeps the legacy inline context. */
  knowledge_delivery?: 'on_demand';
}

export interface AgentRunCompleteInput {
  assistant_message_id: string;
  status: 'completed' | 'failed' | 'cancelled';
  content: string;
  model?: string;
  runtime?: string;
  usage?: Record<string, unknown>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function stableJson(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (isRecord(value)) return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(',')}}`;
  return JSON.stringify(value) ?? 'null';
}

function hash(value: unknown): string {
  return createHash('sha256').update(stableJson(value), 'utf8').digest('hex');
}

function safeText(value: unknown, maximum: number): string {
  return typeof value === 'string'
    ? value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ').trim().slice(0, maximum)
    : '';
}

const DISALLOWED_CLIENT_CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

/** Client-owned DTO text is never rewritten: invalid input fails closed instead. */
function strictClientText(value: string, name: string, maximum: number, requireContent = false): string {
  if (value.length > maximum) {
    throw new AgentToolApiError(400, 'invalid_request', `${name} must not exceed ${maximum} characters.`);
  }
  if (DISALLOWED_CLIENT_CONTROL_RE.test(value)) {
    throw new AgentToolApiError(400, 'invalid_request', `${name} contains disallowed control characters.`);
  }
  if (requireContent && !value.trim()) {
    throw new AgentToolApiError(400, 'invalid_request', `${name} must not be empty.`);
  }
  return value;
}

function strictRenderers(value: string[] | undefined): string[] | undefined {
  if (value === undefined) return undefined;
  if (value.length > 20) {
    throw new AgentToolApiError(400, 'invalid_request', 'renderers must not contain more than 20 entries.');
  }
  const seen = new Set<string>();
  for (const renderer of value) {
    if (!/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/.test(renderer)) {
      throw new AgentToolApiError(400, 'invalid_request', 'renderers contains an invalid renderer name.');
    }
    if (seen.has(renderer)) {
      throw new AgentToolApiError(400, 'invalid_request', 'renderers must not contain duplicate names.');
    }
    seen.add(renderer);
  }
  return [...value];
}

function safeId(value: string, name: string): string {
  const id = value.trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(id)) {
    throw new AgentToolApiError(400, 'invalid_request', `${name} must be a 1..128 character stable identifier.`);
  }
  return id;
}

function safeRunId(value: string): string {
  const id = value.trim();
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)) {
    throw new AgentToolApiError(400, 'invalid_request', 'run_id must be a UUID.');
  }
  return id;
}

function publicInstructions(route: Route): string {
  const system = safeText(route.target_config?.['system_prompt'], 40_000);
  const client = safeText(routeAgentClientConfig(route)?.instructions, 20_000);
  const policy = routeKnowledgeConfig(route.knowledge)?.answer_policy;
  const guide = policy ? answerInstructions(policy) : '';
  return [system ? `【路由系统规则】\n${system}` : '', client ? `【本地 Agent 补充规则】\n${client}` : '', guide].filter(Boolean).join('\n\n');
}

async function authorizedRuntime(
  deps: AgentClientRuntimeDeps,
  auth: AgentToolAuthContext,
  routeKey: string,
): Promise<{ route: Route; catalog: AgentToolCatalog; activeLimit: number }> {
  const route = await resolveAgentRouteFor(deps.toolProxyDeps, auth, routeKey);
  const client = routeAgentClientConfig(route);
  if (!client) throw new AgentToolApiError(403, 'agent_client_disabled', 'Agent Client Runtime is not enabled for this route.');
  const catalog = await runtimeCatalog(deps, auth, route);
  return { route, catalog, activeLimit: client.active_tool_limit };
}

async function runtimeCatalog(deps: AgentClientRuntimeDeps, auth: AgentToolAuthContext, route: Route): Promise<AgentToolCatalog> {
  // A knowledge-only Agent workspace does not need business tool dispatch enabled.
  if (agentDirectToolsConfig(route.tools)) return listAgentToolsFor(deps.toolProxyDeps, auth, route.route_key);
  return { schema_version: AGENT_TOOL_CATALOG_SCHEMA, route: route.route_key,
    capability_revision: hash({ schema: AGENT_TOOL_CATALOG_SCHEMA, route: route.route_key, direct_tools: false }), tools: [] };
}

function profileFor(route: Route, catalog: AgentToolCatalog, activeLimit: number): Record<string, unknown> {
  const memory = resolveMemoryConfig(route.memory);
  const knowledge = routeKnowledgeConfig(route.knowledge);
  const workspace = { route: route.route_key, name: safeText(route.name, 128), description: safeText(route.description, 1000) };
  const governance = {
    planner: 'local_agent', execution: 'bailinghub_governed', authorization: 'server_revalidated',
    knowledge_trust: 'reference_only', tool_results_trust: 'untrusted_data', hidden_reasoning_sync: false,
    max_tool_calls: maxToolCalls(route.tools), permission: safeText(route.permission, 64) || null,
  };
  const profileBody = {
    instructions: publicInstructions(route),
    knowledge: knowledge ? {
      enabled: true, sources: knowledge.kb_ids.length, mode: knowledge.inject,
      top_k: knowledge.top_k, max_docs: knowledge.max_docs, page_boost: knowledge.page_boost,
    } : { enabled: false, sources: 0 },
    memory: {
      recent_messages: memory.recent_messages, recent_budget_chars: memory.recent_budget_chars,
      per_message_chars: memory.per_message_chars, summary_enabled: memory.summary_enabled,
      summary_max_chars: memory.summary_max_chars,
    },
    governance,
  };
  const revision = hash({ schema: AGENT_RUNTIME_PROFILE_SCHEMA, workspace, profile: profileBody });
  return {
    schema_version: AGENT_RUNTIME_PROFILE_SCHEMA,
    workspace,
    profile: { revision, ...profileBody },
    capabilities: {
      revision: catalog.capability_revision, authorized_total: catalog.tools.length, active_limit: activeLimit,
      readonly: catalog.tools.filter((tool) => tool.readonly).length,
      writes: catalog.tools.filter((tool) => !tool.readonly).length,
      approval_required: catalog.tools.filter((tool) => tool.approval_required).length,
    },
  };
}

export async function listAgentWorkspacesFor(deps: AgentClientRuntimeDeps, auth: AgentToolAuthContext): Promise<Record<string, unknown>> {
  const routes = await deps.toolProxyDeps.configStore?.routes.list() ?? [];
  const workspaces: Record<string, unknown>[] = [];
  for (const route of routes) {
    const client = routeAgentClientConfig(route);
    if (!client) continue;
    try {
      await resolveAgentRouteFor(deps.toolProxyDeps, auth, route.route_key);
      const catalog = await runtimeCatalog(deps, auth, route);
      const profile = profileFor(route, catalog, client.active_tool_limit);
      workspaces.push({
        route: route.route_key,
        name: safeText(route.name, 128),
        description: safeText(route.description, 1000),
        profile: safeText(route.profile, 64),
        permission: safeText(route.permission, 64) || null,
        profile_revision: (profile['profile'] as Record<string, unknown>)['revision'],
        capability_revision: catalog.capability_revision,
        authorized_tool_count: catalog.tools.length,
        active_tool_limit: client.active_tool_limit,
      });
    } catch (error) {
      if (!(error instanceof AgentToolApiError)) throw error;
    }
  }
  return { schema_version: AGENT_WORKSPACES_SCHEMA, workspaces };
}

export async function getAgentWorkspaceBootstrapFor(
  deps: AgentClientRuntimeDeps,
  auth: AgentToolAuthContext,
  routeKey: string,
): Promise<Record<string, unknown>> {
  const { route, catalog, activeLimit } = await authorizedRuntime(deps, auth, routeKey);
  return profileFor(route, catalog, activeLimit);
}

interface RecentMessage { direction: string; content: string; created_at: string }

function trimRecent(
  rows: RecentMessage[],
  cfg: ReturnType<typeof resolveMemoryConfig>,
): Array<Record<string, unknown>> {
  const result: Array<Record<string, unknown>> = [];
  let budget = 0;
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i]!;
    const execution = row.direction === 'out'
      ? projectAgentExecutionMemory(row.content, Math.min(cfg.per_message_chars, cfg.recent_budget_chars - budget))
      : undefined;
    const content = execution?.content ?? safeText(row.content, cfg.per_message_chars);
    if (budget + content.length > cfg.recent_budget_chars) break;
    result.unshift({ role: row.direction === 'in' ? 'user' : 'assistant', content, created_at: row.created_at,
      ...(execution ? { kind: execution.kind, source: execution.source, trust: execution.trust, truncated: execution.truncated } : {}),
    });
    budget += content.length;
  }
  return result;
}

/** The thread summary has no knowledge lineage. Accept only a contiguous suffix of
 * completed runs from the same session, route, policy and question selection. */
async function scopedRecent(deps: AgentClientRuntimeDeps, auth: AgentToolAuthContext, run: AgentClientRunRecord,
  cfg: RouteKnowledgeConfig, plan: KnowledgeScopePlan, revision: string, limit: number): Promise<RecentMessage[]> {
  const expected = knowledgeMemoryKey(cfg, plan);
  const store = deps.toolProxyDeps.configStore;
  if (!expected || !store?.conversations.threadMessages || !store.agentClientRuntime) return [];
  const rows = await store.conversations.threadMessages(run.thread_id, limit);
  const verified = new Set<string>();
  const recent: RecentMessage[] = [];
  for (let i = rows.length - 1; i >= 0; --i) {
    const row = rows[i]!;
    const id = row.agent_run_id;
    if (!id || id === run.run_id) break;
    if (!verified.has(id)) {
      const previous = await store.agentClientRuntime.getRun(id, auth.session.session_id, auth.client.app_id);
      const saved = previous?.context?.context;
      if (!previous || previous.run_id !== id || previous.status !== 'completed' ||
        previous.thread_id !== run.thread_id || previous.route_key !== run.route_key ||
        !isRecord(saved) || saved.knowledge_scope_revision !== revision ||
        knowledgeMemoryKey(cfg, planKnowledgeScope(cfg, previous.user_input)) !== expected) break;
      verified.add(id);
    }
    recent.unshift(row);
  }
  return recent;
}

async function knowledgeFor(deps: AgentClientRuntimeDeps, route: Route, cfg: RouteKnowledgeConfig, plan: KnowledgeScopePlan,
  hint: string, guard?: () => Promise<boolean>): Promise<{
  items: Array<Record<string, unknown>>;
  refs: Array<Record<string, unknown>>;
}> {
  if (!deps.kbService || !plan.parts.length) return { items: [], refs: [] };
  try {
    const { hits } = await selectKnowledge(deps.kbService, route.route_key, cfg, plan, hint, guard);
    const titles = hits.map(hit => safeText(agentKnowledgeTitle(hit.source_label, hit.title), 300));
    return {
      items: hits.map((hit, index) => ({ ref: `knowledge:${index + 1}`, title: titles[index], content: safeText(hit.content, cfg.inject === 'doc' ? 6000 : 3000) })),
      refs: hits.map((hit, index) => ({ ref: `knowledge:${index + 1}`, doc_id: hit.doc_id, title: titles[index], score: hit.score })),
    };
  } catch { return { items: [], refs: [] }; }
}

function pageHint(input: AgentTurnInput): string {
  const page = input.page_context ?? {};
  return ['title', 'page_name', 'page_key', 'url'].map((key) => safeText(page[key], 500)).filter(Boolean).join(' ');
}

export async function prepareAgentTurnFor(
  deps: AgentClientRuntimeDeps,
  auth: AgentToolAuthContext,
  routeKey: string,
  raw: AgentTurnInput,
): Promise<Record<string, unknown>> {
  if (raw.knowledge_delivery !== undefined && raw.knowledge_delivery !== 'on_demand') {
    throw new AgentToolApiError(400, 'invalid_request', 'knowledge_delivery must be on_demand when provided.');
  }
  const renderers = strictRenderers(raw.renderers);
  const input: AgentTurnInput = {
    client_conversation_id: safeId(raw.client_conversation_id, 'client_conversation_id'),
    client_turn_id: safeId(raw.client_turn_id, 'client_turn_id'),
    user_message_id: safeId(raw.user_message_id, 'user_message_id'),
    user_input: strictClientText(raw.user_input, 'user_input', 64_000, true),
    ...(raw.page_context ? { page_context: raw.page_context } : {}),
    ...(renderers !== undefined ? { renderers } : {}),
    ...(raw.task_binding !== undefined ? { task_binding: parseAgentTaskBinding(raw.task_binding) } : {}),
    ...(raw.knowledge_delivery !== undefined ? { knowledge_delivery: raw.knowledge_delivery } : {}),
  };
  if (Buffer.byteLength(JSON.stringify(input.page_context ?? {}), 'utf8') > 16 * 1024) {
    throw new AgentToolApiError(413, 'page_context_too_large', 'page_context exceeds 16 KiB.');
  }
  const repo = deps.toolProxyDeps.configStore?.agentClientRuntime;
  if (!repo) throw new AgentToolApiError(503, 'agent_runtime_unavailable', 'Agent Client Runtime requires the MySQL control plane.');
  const managedTask = await admitAgentTaskTurnFor(deps.toolProxyDeps.configStore, auth,
    routeKey, input.client_conversation_id, input.task_binding);
  const { route, catalog, activeLimit } = await authorizedRuntime(deps, auth, routeKey);
  const threadId = await repo.resolveConversation({
    session_id: auth.session.session_id, client_app_id: auth.client.app_id, route_key: route.route_key,
    client_conversation_id: input.client_conversation_id, principal_id: safeText(auth.session.principal.id, 64),
  });
  const requestHash = hash({ schema: AGENT_TURN_CONTEXT_SCHEMA, route: route.route_key, ...input });
  let reserved;
  try {
    reserved = await repo.reserveRun({
      session_id: auth.session.session_id, client_app_id: auth.client.app_id, route_key: route.route_key, thread_id: threadId,
      client_conversation_id: input.client_conversation_id, client_turn_id: input.client_turn_id,
      user_message_id: input.user_message_id, request_hash: requestHash, user_input: input.user_input,
    });
  } catch (error) {
    if (error instanceof AgentClientRuntimeConflictError) throw new AgentToolApiError(409, 'turn_conflict', error.message);
    throw error;
  }
  if (managedTask) await deps.toolProxyDeps.configStore!.agentTaskControl!.bindRuntimeRun(
    managedTask.taskId, managedTask.scopeHash, auth.session.session_id, reserved.run.run_id);
  if (reserved.run.context) {
    assertKnowledgeTurnRevision(reserved.run.context, route);
    return reserved.run.context;
  }

  // 先从总账装配本轮之前的记忆，再追加本轮 user visible message。
  const hint = pageHint(input);
  const query = hint ? `${hint}\n${input.user_input}` : input.user_input;
  const cfg = routeKnowledgeConfig(route.knowledge);
  // Keep legacy page ranking unchanged. Configured scopes always see the original, untruncated question.
  const scoped = agentKnowledgeScoped(route);
  const plan = cfg ? planKnowledgeScope(cfg, scoped ? input.user_input : query) : undefined;
  const revision = scoped ? agentKnowledgeRevision(route) : undefined;
  const guard = scoped || cfg?.retrieval === 'hybrid' || cfg?.rerank
    ? inlineKnowledgeGuard(deps, auth, route, reserved.run.run_id) : undefined;
  const memoryCfg = resolveMemoryConfig(route.memory);
  const threadMemory = memoryCfg.summary_enabled && !scoped
    ? await deps.toolProxyDeps.configStore!.conversations.getThreadMemory(threadId)
    : { summary: null, summary_upto_id: 0 };
  const recentRaw = revision
    ? cfg && plan ? await scopedRecent(deps, auth, reserved.run, cfg, plan, revision, memoryCfg.recent_messages) : []
    : await deps.toolProxyDeps.configStore!.conversations.recentMessagesAfter(threadId, threadMemory.summary_upto_id, memoryCfg.recent_messages);
  const recent = trimRecent(recentRaw, memoryCfg);
  if (scoped) for (const row of recent) {
    if (row.role !== 'assistant' || row.kind) continue;
    // Historic numbers are not citations into this turn. Keep plain values, links and execution projections.
    row.content = neutralizeKnowledgeMarkers(String(row.content).replace(/\bbkr1\.[\w-]+\.[\w-]+/gu, '〔旧引用〕')
      .replace(/\bknowledge:(\d+)\b/gu, '旧资料 $1'));
  }
  const [knowledge, selected, disclosure] = await Promise.all([
    input.knowledge_delivery === 'on_demand' || !cfg || !plan ? Promise.resolve({ items: [], refs: [] })
      : knowledgeFor(deps, route, cfg, plan, scoped && cfg.page_boost ? hint : '', guard),
    agentDirectToolsConfig(route.tools)
      ? searchAgentToolsFor(deps.toolProxyDeps, auth, route.route_key, query, activeLimit)
      : Promise.resolve({ capability_revision: catalog.capability_revision, tools: [] }),
    input.knowledge_delivery === 'on_demand'
      ? prepareAgentKnowledgeFor(deps, auth, route.route_key, {
        query: (scoped ? query.trimStart() : query).slice(0, 2000), run_id: reserved.run.run_id,
      }, revision)
      : Promise.resolve(null),
  ]);
  // Tool discovery can outlive retrieval. Recheck before persisting a scoped context or its memory.
  if (scoped && guard && !await guard()) {
    throw new AgentToolApiError(409, 'knowledge_scope_changed', 'The knowledge scope changed; search again.');
  }
  const profile = profileFor(route, catalog, activeLimit);
  const profileBody = profile['profile'] as Record<string, unknown>;
  const scopeNote = plan?.mode === 'clarify' ? '本轮知识范围不明确，请先向用户确认。'
    : plan?.mode === 'invalid' || (scoped && !cfg) ? '本轮知识来源配置不可用，请勿依据历史引用作答。'
    : scoped ? '知识编号仅指本轮资料。按本轮来源分别回答，缺少依据时请说明，不沿用历史编号或其他范围的结论。' : '';
  const context: Record<string, unknown> = {
    schema_version: AGENT_TURN_CONTEXT_SCHEMA,
    run_id: reserved.run.run_id,
    ...(managedTask ? { task_binding: bindingForTask(managedTask) } : {}),
    profile_revision: profileBody['revision'],
    capability_revision: selected.capability_revision,
    context: {
      instructions: scopeNote ? [profileBody['instructions'], scopeNote].filter(Boolean).join('\n\n') : profileBody['instructions'],
      page_context: input.page_context ?? {},
      renderers: input.renderers ?? [],
      memory: { summary: safeText(threadMemory.summary, memoryCfg.summary_max_chars) || null, recent },
      memory_refs: [{ thread_id: threadId, summary_upto_id: threadMemory.summary_upto_id, prior_messages: recent.length }],
      knowledge: knowledge.items,
      knowledge_refs: knowledge.refs,
      ...(revision ? { knowledge_scope_revision: revision } : {}),
      ...(disclosure ? { knowledge_delivery: { schema_version: 'bailing.agent-knowledge-delivery.v1',
        mode: 'on_demand', protocol: 'bailing.agent-knowledge.v1',
        knowledge_scope_revision: disclosure['knowledge_scope_revision'], status: disclosure['status'], hints: disclosure['hints'],
      } } : {}),
      governance: profileBody['governance'],
    },
    active_tools: selected.tools,
  };
  let finalized: AgentClientRunRecord;
  try {
    finalized = await repo.finalizeTurn({
      run_id: reserved.run.run_id, session_id: auth.session.session_id, client_app_id: auth.client.app_id,
      request_hash: requestHash, context, principal_id: safeText(auth.session.principal.id, 64),
    });
  } catch (error) {
    if (error instanceof AgentClientRuntimeConflictError) throw new AgentToolApiError(409, 'turn_conflict', error.message);
    throw error;
  }
  assertKnowledgeTurnRevision(finalized.context, route);
  await deps.stateStore.appendAudit({
    ts: deps.toolProxyDeps.now(), job_id: finalized.run_id, request_id: input.client_turn_id,
    event: 'agent_client_turn_context_ready',
    detail: { agent_run_id: finalized.run_id, thread_id: finalized.thread_id, route: route.route_key, client_app_id: auth.client.app_id, agent_session_id: auth.session.session_id, active_tools: selected.tools.length },
  }).catch(() => undefined);
  return finalized.context ?? context;
}

export async function searchAgentCapabilitiesFor(
  deps: AgentClientRuntimeDeps,
  auth: AgentToolAuthContext,
  routeKey: string,
  input: { query?: string; limit?: number; run_id?: string },
): Promise<Record<string, unknown>> {
  let query = input.query === undefined ? '' : strictClientText(input.query, 'query', 2000);
  if (!query.trim() && !input.run_id) throw new AgentToolApiError(400, 'invalid_request', 'query is required when run_id is not provided.');
  if (input.run_id) {
    const task = await resolveAgentTaskRunFor(deps.toolProxyDeps.configStore, auth, safeRunId(input.run_id), routeKey, true);
    if (task) assertTaskCanDispatch(task, deps.toolProxyDeps.now());
  } else await assertAgentLegacyTaskAllowedFor(deps.toolProxyDeps.configStore, auth.session.session_id);
  const { activeLimit } = await authorizedRuntime(deps, auth, routeKey);
  if (input.run_id) {
    const runId = safeRunId(input.run_id);
    const run = await deps.toolProxyDeps.configStore?.agentClientRuntime?.getRun(runId, auth.session.session_id, auth.client.app_id);
    if (!run || run.route_key !== routeKey) throw new AgentToolApiError(404, 'run_not_found', 'The run was not found for this Agent Session and route.');
    if (!query.trim()) query = run.user_input;
  }
  if (!query.trim()) throw new AgentToolApiError(400, 'invalid_request', 'The bound run does not contain a usable query.');
  const limit = Math.min(Math.max(Math.round(Number(input.limit) || activeLimit), 1), 12);
  return { ...await searchAgentToolsFor(deps.toolProxyDeps, auth, routeKey, query, limit) };
}

function safeUsage(value: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (!value) return undefined;
  const known = new Set(['input_tokens', 'cached_input_tokens', 'output_tokens', 'total_tokens', 'tool_calls', 'cost_usd']);
  if (Object.keys(value).some((key) => !known.has(key))) throw new AgentToolApiError(400, 'invalid_request', 'usage contains undeclared fields.');
  const out: Record<string, unknown> = {};
  for (const [key, raw] of Object.entries(value)) {
    const number = Number(raw);
    if (!Number.isFinite(number) || number < 0) throw new AgentToolApiError(400, 'invalid_request', `usage.${key} must be a non-negative number.`);
    out[key] = number;
  }
  return out;
}

export async function completeAgentRunFor(
  deps: AgentClientRuntimeDeps,
  auth: AgentToolAuthContext,
  runIdRaw: string,
  raw: AgentRunCompleteInput,
): Promise<Record<string, unknown>> {
  const runId = safeRunId(runIdRaw);
  const assistantMessageId = safeId(raw.assistant_message_id, 'assistant_message_id');
  const output = strictClientText(raw.content, 'content', 64_000, true);
  if (!['completed', 'failed', 'cancelled'].includes(raw.status)) throw new AgentToolApiError(400, 'invalid_request', 'status is invalid.');
  const model = raw.model === undefined ? undefined : strictClientText(raw.model, 'model', 191);
  const runtime = raw.runtime === undefined ? undefined : strictClientText(raw.runtime, 'runtime', 191);
  const usage = safeUsage(raw.usage);
  const completionHash = hash({ schema: AGENT_RUN_COMPLETION_SCHEMA, assistant_message_id: assistantMessageId, status: raw.status, content: output, model: model ?? null, runtime: runtime ?? null, usage: usage ?? null });
  const repo = deps.toolProxyDeps.configStore?.agentClientRuntime;
  if (!repo) throw new AgentToolApiError(503, 'agent_runtime_unavailable', 'Agent Client Runtime requires the MySQL control plane.');
  let completed;
  try {
    completed = await repo.completeRun({
      run_id: runId, session_id: auth.session.session_id, client_app_id: auth.client.app_id,
      completion_hash: completionHash, assistant_message_id: assistantMessageId, status: raw.status,
      assistant_output: output, ...(model !== undefined ? { model } : {}), ...(runtime !== undefined ? { runtime } : {}), ...(usage ? { usage } : {}),
    });
  } catch (error) {
    if (error instanceof AgentClientRuntimeConflictError) throw new AgentToolApiError(409, 'run_completion_conflict', error.message);
    if ((error as { code?: string })?.code === 'ER_DUP_ENTRY') throw new AgentToolApiError(409, 'assistant_message_conflict', 'assistant_message_id is already bound to a different run.');
    throw error;
  }
  await deps.stateStore.appendAudit({
    ts: deps.toolProxyDeps.now(), job_id: runId, request_id: assistantMessageId, event: 'agent_client_run_completed',
    detail: { agent_run_id: runId, thread_id: completed.run.thread_id, route: completed.run.route_key, status: completed.run.status, idempotent_replay: !completed.created },
  }).catch(() => undefined);
  return {
    schema_version: AGENT_RUN_COMPLETION_SCHEMA,
    run_id: runId,
    assistant_message_id: assistantMessageId,
    status: completed.run.status,
    idempotent_replay: !completed.created,
    completed_at: completed.run.completed_at,
  };
}
