import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { handleAdminKbApiFor, type AdminKbApiDeps } from './admin-kb';
import { handleAdminDispatchConfigApiFor } from './admin-dispatch-config';
import type { ConfigStoreContract } from '../infrastructure/config/configstore';
import { routeKnowledgeConfig } from '../core/config/route-config';
import type { Route } from '../core/contracts/types';

const rank = { credential: 'ranker', model: 'demo-v1', candidates: 8 };
const query = { query: '  如何恢复？ ', compare: true };

async function post(body: unknown, invoke: (req: IncomingMessage, res: ServerResponse) => Promise<boolean>) {
  let status = 0, output = '';
  const req = Readable.from([Buffer.from(JSON.stringify(body))]) as unknown as IncomingMessage;
  const res = {
    writeHead(code: number) { status = code; },
    end(data: string) { output = data; },
  } as unknown as ServerResponse;
  assert.equal(await invoke(req, res), true);
  assert.doesNotMatch(output, /synthetic-private/);
  return { status, body: JSON.parse(output) };
}

test('KB hit-test preserves the vector response and validates comparisons before running a model', async () => {
  const searches: unknown[][] = [], comparisons: unknown[][] = [];
  const deps = { kbService: {
    search: async (...args: unknown[]) => { searches.push(args); return []; },
    compare: async (...args: unknown[]) => {
      comparisons.push(args);
      if (args[1] === 'error') throw new Error('synthetic-private');
      return { vector: {}, hybrid: {} };
    },
  }, canCompareRerank: false } as unknown as AdminKbApiDeps;
  const hit = (body: unknown) => post(body, (req, res) => handleAdminKbApiFor(deps, 'POST', '/admin/api/kb/demo/hittest', req, res));
  assert.deepEqual((await hit({ query: 'text' })).body, { hits: [] });
  assert.deepEqual(searches, [['demo', 'text', 5, -1]]);
  assert.equal((await hit({ ...query, rerank: rank })).status, 403);
  assert.equal((await hit(query)).status, 200);
  assert.deepEqual(comparisons, [['demo', '如何恢复？', 5, 0.35, { retrieval: 'hybrid', rerank: undefined }]]);
  deps.canCompareRerank = true;
  for (const invalid of [
    { query: ' ' }, { query: 10 }, { query: 'x'.repeat(2001) }, { top_k: 0 }, { top_k: 21 }, { top_k: 2.5 },
    { min_score: -1 }, { min_score: 1.1 }, { retrieval: 'auto' }, { rerank: true },
    { rerank: { ...rank, base_url: 'https://example.org' } }, { rerank: { ...rank, candidates: 9 } },
  ]) assert.equal((await hit({ ...query, ...invalid })).status, 400);
  assert.equal(comparisons.length, 1);
  assert.equal((await hit({ ...query, query: 'error' })).status, 400);
  assert.equal((await hit({ ...query, retrieval: 'vector', top_k: 20, min_score: 0, rerank: rank })).status, 200);
  assert.deepEqual(comparisons.at(-1), ['demo', '如何恢复？', 20, 0, { retrieval: 'vector', rerank: rank }]);
  assert.equal(searches.length, 1);
});

test('route administration persists only the configured rerank profile and accepts legacy vector routes', async () => {
  const writes: Route[] = [];
  const profile = { kind: 'rerank', enabled: true, api_key: 'synthetic-private' };
  const configStore = {
    credentials: { get: async (id: string) => id === 'ranker' ? profile : null },
    routes: { upsert: async (row: Route) => { writes.push(row); } },
  } as unknown as ConfigStoreContract;
  const knowledge = { kb_ids: ['demo'], retrieval: 'hybrid', rerank: rank };
  const save = (settings: unknown) => post({ route_key: 'demo.chat', target_config: { credential: 'chat' }, knowledge: settings }, (req, res) =>
    handleAdminDispatchConfigApiFor({ configStore, refreshTargets: async () => {}, defaultProfile: 'default' },
      'POST', '/admin/api/routes', req, res));
  for (const bad of [{ ...rank, model: 'a b' }, { ...rank, credential: 'missing' },
    { ...rank, api_key: 'synthetic-private' }, { ...rank, candidates: 30 }, {}, null]) {
    assert.equal((await save({ ...knowledge, rerank: bad })).status, 400);
  }
  for (const kind of ['chat', 'embedding', 'both']) {
    profile.kind = kind;
    assert.equal((await save(knowledge)).status, 400);
  }
  profile.kind = 'rerank'; profile.enabled = false;
  assert.equal((await save(knowledge)).status, 400);
  assert.equal(writes.length, 0);
  profile.enabled = true;
  assert.equal((await save(knowledge)).status, 200);
  assert.equal((await save({ kb_id: 'demo' })).status, 200);
  assert.deepEqual(writes[0]?.knowledge, knowledge);
  assert.equal(routeKnowledgeConfig(writes[1]?.knowledge)?.rerank, undefined);
  assert.equal(routeKnowledgeConfig({ ...knowledge, retrieval: 'unknown' })?.rerank, undefined);
  assert.doesNotMatch(JSON.stringify(writes), /synthetic-private/);
});

test('route comparison uses a saved policy only, checks permissions and never leaks credentials or an old baseline', async () => {
  const cfg = { kb_ids: ['guide', 'studio'], scopes: [{ label: '专业版', kb_ids: ['studio'] }], rerank: rank };
  const saved = { route_key: 'sample', knowledge: cfg, enabled: true };
  const calls: string[][] = [];
  const deps = {
    getRoute: async () => saved,
    canCompareRoutes: false, canCompareRerank: false,
    kbService: {
      async searchMulti(ids: string[]) {
        calls.push(ids);
        return ids.map((id, i) => ({ kb_id: id, doc_id: i + 1, content: '正文'.repeat(300), title: '指南', seq: 2, score: 0.7, revision: 'synthetic-private' }));
      },
      async confirmKnowledge() { /* fixture */ },
    },
  };
  const body = { route_key: 'sample', query: '专业版如何添加？' };
  const call = (extra: Record<string, unknown> = {}) => post({ ...body, ...extra }, (req, res) =>
    handleAdminKbApiFor(deps as unknown as AdminKbApiDeps, 'POST', '/admin/api/kb/compare-route', req, res));
  assert.equal((await call()).status, 403);
  deps.canCompareRoutes = true;
  assert.equal((await call()).status, 403);
  deps.canCompareRerank = true;
  for (const extra of [{ query: '' }, { query: 'a'.repeat(2001) }, { kb_ids: ['another'] }, { rerank: rank }, { scopes: [] }]) {
    assert.equal((await call(extra)).status, 400);
  }
  assert.equal(calls.length, 0);
  const preview = await call();
  assert.equal(preview.status, 200);
  assert.deepEqual(calls, [['guide', 'studio'], ['studio']]);
  assert.equal(preview.body.mode, 'single');
  assert.deepEqual(preview.body.excluded_kb_ids, ['guide']);
  assert.equal(preview.body.scoped.hits[0].source_label, '专业版');
  assert.equal(preview.body.scoped.hits[0].snippet.length, 280);
  assert.equal(preview.body.scoped.hits[0].seq, 1);
  assert.equal((await call({ query: '如何添加？' })).body.reused, true);
  assert.equal(calls.length, 3);
  cfg.scopes[0]!.kb_ids = ['outside'];
  assert.equal((await call()).status, 400);
  assert.equal(calls.length, 3);
  cfg.scopes[0]!.kb_ids = ['studio'];
  deps.kbService.confirmKnowledge = async () => { saved.enabled = false; };
  const revoked = await call();
  assert.equal(revoked.status, 409);
  assert.equal(revoked.body.baseline, undefined);
});

test('answer preview pins the saved route, reuses scoped hits and never provides tools, visitor state, billing or another model', async () => {
  const cfg = { kb_ids: ['one', 'two'], scopes: [{ label: '桌面版', kb_ids: ['two'] }], answer_policy: 'preferred' };
  const route = {
    route_key: 'support', enabled: true, target: 'llm', target_config: { credential: 'answer', model: 'one-model', input: { image: { mode: 'inline' } } },
    knowledge: cfg, tools: { sources: [{}] }, delivery: { type: 'channel' },
  };
  const calls: string[][] = [];
  const policies: string[] = [];
  let changed = false, paused = false;
  const marks: unknown[] = [];
  const deps = {
    now: () => 'now', stateStore: { async appendAudit(entry: unknown) { marks.push(entry); } },
    canCompareRoutes: true, canCompareRerank: true, canCompareAnswers: false,
    getRoute: async () => structuredClone(route),
    kbService: {
      async searchMulti(ids: string[]) {
        calls.push(ids);
        return [{ kb_id: 'two', doc_id: 2, score: .7, title: '本地文档', content: '检查订单状态', seq: 2 }];
      },
      async confirmKnowledge() { if (changed) throw new Error('synthetic-private'); },
    },
    answerPreview: {
      cfg: { llmCredentials: {}, defaultProfile: 'default' }, isPaused: () => paused,
      credentials: { get: async (name: string) => name === 'answer' ? { enabled: true, kind: 'chat', api_key: 'synthetic-private', base_url: 'https://example.test' } : null },
      adapter: { async run(ctx: import('../core/targets/adapter').AdapterContext) {
        const policy = ctx.answerEvidence?.policy ?? 'reference';
        policies.push(policy);
        assert.equal(ctx.targetConfig.model, 'one-model');
        assert.equal(ctx.send || ctx.chatBilling || ctx.tools || ctx.stream || ctx.userFiles || ctx.userImages, undefined);
        assert.deepEqual(ctx.metadata, {});
        assert.match(ctx.input, /检查订单状态/);
        if (policy === 'reference') throw new Error('synthetic-private');
        return { ok: true, output: { text: '检查订单状态。 [1]', model: 'one-model' }, usage: { tokens: 11 } };
      } },
    },
  };
  const body = { query: '桌面版查订单', route_key: 'support' };
  const run = (extra: Record<string, unknown> = {}) => post({ ...body, ...extra }, (req, res) =>
    handleAdminKbApiFor(deps as unknown as AdminKbApiDeps, 'POST', '/admin/api/kb/compare-answers', req, res));
  assert.equal((await run()).status, 403);
  deps.canCompareAnswers = true;
  for (const extra of [{ model: 'another' }, { kb_ids: ['one'] }, { tools: [] }, { system_prompt: 'change' }, { credential: 'another' }]) {
    assert.equal((await run(extra)).status, 400);
  }
  paused = true;
  assert.equal((await run()).status, 503);
  paused = false;
  assert.deepEqual(calls, []);
  const { status, body: response } = await run();
  assert.equal(status, 200);
  assert.deepEqual(calls, [['two']]);
  assert.deepEqual(policies, ['reference', 'preferred', 'strict']);
  assert.equal(response.baseline, undefined);
  assert.equal(response.saved_policy, 'preferred');
  assert.deepEqual(response.answers.map((a: Record<string, unknown>) => a.ok), [false, true, true]);
  assert.deepEqual(response.answers[1].cited, [1]);
  assert.equal(response.answers[1].tokens, 11);
  assert.equal(marks.length, 1);
  assert.doesNotMatch(JSON.stringify(marks), /桌面版|订单|synthetic-private/);
  changed = true;
  assert.equal((await run()).status, 409);
  assert.equal(policies.length, 3);
  changed = false;
  deps.answerPreview.adapter.run = async () => {
    route.target_config.model = 'new-model';
    return { ok: true, output: { text: 'synthetic-private', model: 'one-model' }, usage: { tokens: 1 } };
  };
  assert.equal((await run()).status, 409);
  assert.equal(marks.length, 1);
});
