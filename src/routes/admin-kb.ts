// 后台知识库 API：知识库、文档、拉取式数据源、同步和命中测试。
// 运行时知识注入在 knowledge-runtime；这里仅承接控制台管理面。
import type { IncomingMessage, ServerResponse } from 'node:http';
import { previewKnowledgeAnswers, type AnswerPreviewDeps } from '../core/runtime/knowledge-preview';
import { errMsg, readBody, send } from '../app/http';
import type { Route } from '../core/contracts/types';
import { planKnowledgeScope, type KnowledgeScopePlan } from '../core/config/knowledge-scope';
import { knowledgePolicyKey, selectKnowledge, type KnowledgeSelection } from '../core/runtime/knowledge-selection';
import { routeKnowledgeConfig, validateKnowledgeRanking, type KnowledgeRanking } from '../core/config/route-config';
import type { RuntimeStateStore } from '../core/state/state-contracts';
import type { KbService } from '../services/kb';
import type { KbSyncService } from '../services/kbsync';

const activePreviews = new WeakSet<KbService>();

export interface AdminKbApiDeps {
  canCompareAnswers?: boolean;
  answerPreview?: AnswerPreviewDeps;
  canCompareRerank?: boolean;
  canCompareRoutes?: boolean;
  getRoute?: (key: string) => Promise<Route | null>;
  kbService: KbService | null;
  kbSync: KbSyncService | null;
  stateStore: RuntimeStateStore;
  now: () => string;
}

function previewPanel(selected: KnowledgeSelection, elapsed: number) {
  const stats = selected.stats;
  return {
    hits: selected.hits.map((hit, i) => ({
      seq: i + 1, doc_id: hit.doc_id, kb_id: hit.kb_id, title: hit.title, score: hit.score,
      snippet: hit.content.slice(0, 280), source_label: hit.source_label, part: hit.part,
    })),
    elapsed_ms: elapsed, reranked: stats?.reranked ?? 0, failed_bases: stats?.failed_bases ?? 0,
    fallback: stats?.fallback, embedding_tokens: stats?.embedding_tokens, rerank_tokens: stats?.rerank_tokens,
  };
}

/** This administrator-only baseline is deliberately broader than an individual query. Never call it from chat. */
async function compareRoute(deps: AdminKbApiDeps, knowledge: KbService, req: IncomingMessage, res: ServerResponse, answers = false) {
  const getRoute = deps.getRoute;
  if (!deps.canCompareRoutes || !getRoute) return send(res, 403, { error: '路由试查需要路由和知识库查看权限' });
  if (answers && !deps.canCompareAnswers) return send(res, 403, { error: '回答对比需要知识库维护、路由管理和凭证查看权限' });
  if (answers && (!deps.answerPreview || deps.answerPreview.isPaused())) return send(res, 503, { error: '回答模型暂不可用或中枢已暂停' });
  const body = await readBody(req);
  const key = typeof body?.route_key === 'string' ? body.route_key.trim() : '';
  const query = typeof body?.query === 'string' ? body.query.trim() : '';
  if (!key || key.length > 191 || !query || query.length > 2000 || Object.keys(body).some(k => k !== 'route_key' && k !== 'query')) {
    return send(res, 400, { error: '请只提交已保存的路由标识和 1–2000 字的试查问题' });
  }
  if (answers && activePreviews.has(knowledge)) return send(res, 429, { error: '已有回答对比正在进行，请稍后再试' });
  if (answers) activePreviews.add(knowledge);
  try {
    const route = await getRoute(key);
    const cfg = route?.enabled && route.route_key === key && routeKnowledgeConfig(route.knowledge);
    if (!cfg || validateKnowledgeRanking(route.knowledge as Record<string, unknown>)) {
      return send(res, 400, { error: '请使用已启用、已绑定知识库且检索配置有效的路由' });
    }
    if (cfg.rerank && !deps.canCompareRerank) return send(res, 403, { error: '重排对比需要知识库维护和模型凭证查看权限' });
    const plan = planKnowledgeScope(cfg, query);
    if (plan.mode === 'invalid') return send(res, 400, { error: '知识范围配置无效，请先检查路由的知识分组' });
    if (answers && route.target !== 'llm') return send(res, 400, { error: '回答对比仅支持中枢托管的 llm 路由' });
    const snapshot = JSON.stringify([route.target, route.target_config, route.permission]);
    const policy = knowledgePolicyKey(cfg);
    const stillAllowed = async () => {
      const current = await getRoute(key);
      const fresh = current?.enabled && current.route_key === key && routeKnowledgeConfig(current.knowledge);
      return !!fresh && knowledgePolicyKey(fresh) === policy && (!answers ||
        (!res.destroyed && !deps.answerPreview?.isPaused() && JSON.stringify([current.target, current.target_config, current.permission]) === snapshot));
    };
    const run = async (selectedPlan: KnowledgeScopePlan) => {
      if (!await stillAllowed()) throw new Error('knowledge scope changed');
      const start = performance.now();
      const selected = await selectKnowledge(knowledge, key, cfg, selectedPlan, '', stillAllowed);
      return { selected, panel: previewPanel(selected, Math.round(performance.now() - start)) };
    };
    if (answers && deps.answerPreview) {
      const scoped = await run(plan);
      const check = async () => {
        await knowledge.confirmKnowledge(key, cfg, scoped.selected.hits);
        if (!await stillAllowed()) throw new Error('knowledge scope changed');
      };
      const preview = await previewKnowledgeAnswers(deps.answerPreview, route, cfg, plan, scoped.selected, query, check);
      await deps.stateStore.appendAudit({
        ts: deps.now(), job_id: '-', request_id: 'kb-preview', event: 'kb_answer_preview',
        detail: { route_key: key, mode: plan.mode, candidates: scoped.selected.hits.length,
          answers: preview.answers.map(a => ({ policy: a.policy, ok: a.ok, elapsed_ms: a.elapsed_ms,
            local_clarification: a.ok ? a.local_clarification : undefined, tokens: a.ok ? a.tokens : undefined, cost_usd: a.ok ? a.cost_usd : undefined })) },
      });
      await check();
      return send(res, 200, { route_key: key, saved_policy: cfg.answer_policy ?? 'reference', ...plan,
        scoped: scoped.panel, ...preview });
    }
    const baseline = await run(planKnowledgeScope({ kb_ids: cfg.kb_ids }, query));
    const reused = plan.mode === 'all';
    const scoped = reused ? baseline : await run(plan);
    const hits = reused ? baseline.selected.hits : [...baseline.selected.hits, ...scoped.selected.hits];
    await knowledge.confirmKnowledge(key, cfg, hits);
    if (!await stillAllowed()) throw new Error('knowledge scope changed');
    return send(res, 200, {
      route_key: key, inject: cfg.inject, ...plan, excluded_kb_ids: cfg.kb_ids.filter(id => !plan.kb_ids.includes(id)),
      baseline: baseline.panel, scoped: scoped.panel, reused,
    });
  } catch {
    return send(res, 409, { error: answers ? '请核对路由、模型凭证与知识资料，服务暂不可用或配置已变化。' : '路由或知识资料已变化，或检索服务不可用，请核对后重新试查' });
  } finally {
    if (answers) activePreviews.delete(knowledge);
  }
}

export async function handleAdminKbApiFor(
  deps: AdminKbApiDeps,
  method: string,
  path: string,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<boolean> {
  if (!deps.kbService || !(path === '/admin/api/kb' || path.startsWith('/admin/api/kb/'))) return false;
  const knowledge = deps.kbService;
  const sync = deps.kbSync;

  if (path === '/admin/api/kb') {
    if (method === 'GET') { send(res, 200, await knowledge.listBases()); return true; }
    if (method === 'POST') {
      const b = (await readBody(req)) as Record<string, unknown>;
      const kbId = String(b['kb_id'] ?? '').trim();
      if (!/^[a-z0-9][a-z0-9_-]{1,63}$/.test(kbId)) { send(res, 400, { error: 'kb_id 仅限小写字母/数字/中划线/下划线' }); return true; }
      if (!b['name'] || !b['credential']) { send(res, 400, { error: 'name / credential 必填' }); return true; }
      try {
        await knowledge.upsertBase({
          kb_id: kbId, name: String(b['name']), credential: String(b['credential']).trim(),
          model: String(b['model'] ?? '').trim() || 'text-embedding-v4',
          dim: Number(b['dim'] ?? 1024) || 1024,
          enabled: b['enabled'] !== false, description: b['description'] ? String(b['description']) : undefined,
          writers: Array.isArray(b['writers']) ? (b['writers'] as unknown[]).map(String).filter(Boolean) : [],
        });
      } catch (e) { send(res, 400, { error: errMsg(e) }); return true; }
      send(res, 200, { ok: true });
      return true;
    }
  }

  const mDocs = path.match(/^\/admin\/api\/kb\/([^/]+)\/docs$/);
  if (mDocs) {
    const kbId = decodeURIComponent(mDocs[1]!);
    if (method === 'GET') { send(res, 200, await knowledge.listDocs(kbId)); return true; }
    if (method === 'POST') {
      const b = (await readBody(req)) as Record<string, unknown>;
      const title = String(b['title'] ?? '').trim();
      const content = String(b['content'] ?? '').trim();
      if (!title || !content) { send(res, 400, { error: 'title / content 必填' }); return true; }
      if (content.length > 500_000) { send(res, 400, { error: '单篇文档上限 50 万字符，请拆分' }); return true; }
      try {
        const docId = await knowledge.addDoc(kbId, title.slice(0, 191), content);
        send(res, 200, { ok: true, doc_id: docId, status: 'embedding' });
      } catch (e) { send(res, 400, { error: errMsg(e) }); }
      return true;
    }
  }

  const mDoc = path.match(/^\/admin\/api\/kb\/([^/]+)\/docs\/(\d+)$/);
  if (mDoc && method === 'DELETE') {
    await knowledge.deleteDoc(decodeURIComponent(mDoc[1]!), Number(mDoc[2]));
    send(res, 200, { ok: true });
    return true;
  }

  // ---- 数据源连接器（拉取式入库）----
  if (sync) {
    const mDsList = path.match(/^\/admin\/api\/kb\/([^/]+)\/datasources$/);
    if (mDsList) {
      const kbId = decodeURIComponent(mDsList[1]!);
      if (!(await knowledge.getBase(kbId))) { send(res, 404, { error: `未知知识库: ${kbId}` }); return true; }
      if (method === 'GET') { send(res, 200, await sync.list(kbId)); return true; }
      if (method === 'POST') {
        const b = (await readBody(req)) as Record<string, unknown>;
        for (const f of ['name', 'db_host', 'db_user', 'db_database', 'query_sql', 'key_field', 'title_field', 'content_template']) {
          if (!String(b[f] ?? '').trim()) { send(res, 400, { error: `${f} 必填` }); return true; }
        }
        try {
          const dsId = await sync.upsert({
            ds_id: b['ds_id'] ? Number(b['ds_id']) : undefined, kb_id: kbId,
            name: String(b['name']).trim(), db_host: String(b['db_host']).trim(),
            db_port: Number(b['db_port'] ?? 3306) || 3306, db_user: String(b['db_user']).trim(),
            db_password: String(b['db_password'] ?? ''), db_database: String(b['db_database']).trim(),
            query_sql: String(b['query_sql']).trim(), key_field: String(b['key_field']).trim(),
            title_field: String(b['title_field']).trim(), content_template: String(b['content_template']),
            interval_min: Math.max(Number(b['interval_min'] ?? 60) || 0, 0), enabled: b['enabled'] !== false,
          });
          send(res, 200, { ok: true, ds_id: dsId });
        } catch (e) { send(res, 400, { error: errMsg(e) }); }
        return true;
      }
    }

    const mDsTest = path.match(/^\/admin\/api\/kb\/([^/]+)\/datasources\/test$/);
    if (mDsTest && method === 'POST') {
      const b = (await readBody(req)) as Record<string, unknown>;
      try {
        // 编辑态密码留空 = 用库里存的那份测
        let password = String(b['db_password'] ?? '');
        if (!password && b['ds_id']) password = (await sync.get(Number(b['ds_id'])))?.db_password ?? '';
        const preview = await sync.preview({
          db_host: String(b['db_host'] ?? '').trim(), db_port: Number(b['db_port'] ?? 3306) || 3306,
          db_user: String(b['db_user'] ?? '').trim(), db_password: password, db_database: String(b['db_database'] ?? '').trim(),
          query_sql: String(b['query_sql'] ?? ''), key_field: String(b['key_field'] ?? '').trim(),
          title_field: String(b['title_field'] ?? '').trim(), content_template: String(b['content_template'] ?? ''),
        });
        send(res, 200, { ok: true, preview });
      } catch (e) { send(res, 400, { error: errMsg(e) }); }
      return true;
    }

    const mDsSync = path.match(/^\/admin\/api\/kb\/([^/]+)\/datasources\/(\d+)\/sync$/);
    if (mDsSync && method === 'POST') {
      const dsId = Number(mDsSync[2]);
      // 异步跑：首轮全量可能要嵌几百篇，不让 admin 请求挂着等；进度看列表 last_status/last_stats
      void sync.sync(dsId, 'manual')
        .then((stats) => deps.stateStore.appendAudit({ ts: deps.now(), job_id: '-', request_id: 'kb-ds', event: 'kb_ds_sync', detail: { ds_id: dsId, trigger: 'manual', ...stats } }))
        .catch((e) => deps.stateStore.appendAudit({ ts: deps.now(), job_id: '-', request_id: 'kb-ds', event: 'kb_ds_sync_error', detail: { ds_id: dsId, trigger: 'manual', error: errMsg(e) } }))
        .catch(() => undefined);
      send(res, 200, { ok: true, started: true });
      return true;
    }

    const mDs = path.match(/^\/admin\/api\/kb\/([^/]+)\/datasources\/(\d+)$/);
    if (mDs && method === 'DELETE') {
      const purged = await sync.remove(Number(mDs[2]));
      send(res, 200, { ok: true, purged_docs: purged });
      return true;
    }
  }

  if ((path === '/admin/api/kb/compare-route' || path === '/admin/api/kb/compare-answers') && method === 'POST') {
    await compareRoute(deps, knowledge, req, res, path === '/admin/api/kb/compare-answers');
    return true;
  }

  const mHit = path.match(/^\/admin\/api\/kb\/([^/]+)\/hittest$/);
  if (mHit && method === 'POST') {
    const b = (await readBody(req)) as Record<string, unknown>;
    if (!b || typeof b !== 'object' || Array.isArray(b)) { send(res, 400, { error: '请提交检索参数' }); return true; }
    const query = String(b['query'] ?? '').trim();
    if (!query) { send(res, 400, { error: 'query 必填' }); return true; }
    if (b.compare === true) {
      if (b.rerank !== undefined && !deps.canCompareRerank) {
        send(res, 403, { error: '重排对比需要知识库维护和模型凭证查看权限' }); return true;
      }
      const problem = validateKnowledgeRanking(b);
      if (problem) { send(res, 400, { error: problem }); return true; }
      const k = b.top_k === undefined ? 5 : b.top_k;
      const min = b.min_score === undefined ? 0.35 : b.min_score;
      if (typeof b.query !== 'string' || query.length > 2000 || typeof k !== 'number' || !Number.isInteger(k) || k < 1 || k > 20 ||
        typeof min !== 'number' || !Number.isFinite(min) || min < 0 || min > 1) {
        send(res, 400, { error: '请输入 1–2000 字的问题、1–20 条结果和 0–1 的向量阈值' }); return true;
      }
      try {
        const comparison = await knowledge.compare(decodeURIComponent(mHit[1]!), query, k, min,
          { retrieval: b.retrieval === 'vector' ? 'vector' : 'hybrid', rerank: b.rerank as KnowledgeRanking['rerank'] });
        send(res, 200, { comparison });
      } catch { send(res, 400, { error: '知识库未启用或检索服务不可用，请核对配置后再试' }); }
      return true;
    }
    try {
      // 命中测试不设 min_score：把低分也亮出来，方便后台判断阈值该设多少
      const hits = await knowledge.search(decodeURIComponent(mHit[1]!), query.slice(0, 2000), Number(b['top_k'] ?? 5) || 5, -1);
      send(res, 200, { hits });
    } catch (e) { send(res, 400, { error: errMsg(e) }); }
    return true;
  }

  const mKb = path.match(/^\/admin\/api\/kb\/([^/]+)$/);
  if (mKb && method === 'DELETE') {
    await knowledge.deleteBase(decodeURIComponent(mKb[1]!));
    send(res, 200, { ok: true });
    return true;
  }

  return false;
}
