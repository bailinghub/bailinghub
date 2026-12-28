import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import type { AppConfig } from '../core/config/config';
import type { Credential, Route } from '../core/contracts/types';
import { injectKnowledgeContext, type KnowledgeRankingStats } from '../core/runtime/knowledge-runtime';
import type { ConfigStoreContract } from '../infrastructure/config/configstore';
import type { KbDocRecord, KbIndexRecord, KnowledgeRepository } from './kb-repository';
import { KbService } from './kb';

const rerank = { credential: 'rank', model: 'reader-v1', candidates: 8 as const };
const hybrid = { retrieval: 'hybrid' as const };
const question = 'E_CASE_409';
function fixture(t: TestContext) {
  const docs = new Map<number, KbDocRecord>();
  const rows = new Map<string, KbIndexRecord[]>();
  const off = new Set<string>();
  const credential: Credential = { name: 'rank', enabled: true, kind: 'rerank', base_url: 'https://rank.example.org/v1', api_key: 'rank-private' };
  const inputs: string[][] = [];
  const route: Route = { route_key: 'sample', enabled: true, name: 'guide', profile: 'default', session_policy: 'new',
    target: 'llm', target_config: { credential: 'chat' }, knowledge: { kb_ids: ['main'], ...hybrid, rerank } };
  const state = { embed: 0, read: 0, corrupt: false, fail: false, onRank: () => {}, onEmbed: () => {} };
  function add(id: number, content: string, score: number, kb = 'main', title = '指南 ' + id) {
    docs.set(id, { doc_id: id, kb_id: kb, title, content, content_hash: 'revision', status: 'ready', chunk_count: 1,
      created_at: '', updated_at: '' });
    const embedding = Buffer.from(Float32Array.from([score, Math.sqrt(1 - score * score)]).buffer);
    if (!rows.has(kb)) rows.set(kb, []);
    rows.get(kb)!.push({ id, doc_id: id, title, content, seq: 0, embedding });
  }
  add(1, '订阅说明', 0.95);
  add(2, 'E_CASE_409 需要核对原单。', 0.1);
  add(3, '修改联系信息', 0.82);
  const base = (id: string) => ({ kb_id: id, name: id, enabled: !off.has(id), dim: 2, credential: 'embed', model: 'embed-v1' });
  const store = { credentials: {
    get: async (name: string) => name === 'embed' ? { ...credential, enabled: true, kind: 'embedding',
      api_key: 'embed-private', base_url: 'https://embed.example.org/v1' } : name === 'rank' ? credential : null,
    touch: async () => {},
  }, routes: { get: async (key: string) => key === route.route_key ? route : null } } as unknown as ConfigStoreContract;
  const repository = {
    getBase: async (id: string) => rows.has(id) ? base(id) : null,
    listBases: async () => [...rows].map(([id, r]) => ({ ...base(id), doc_count: r.length, chunk_count: r.length })),
    listIndexRows: async (id: string) => { state.read++; return rows.get(id)!.map((r) => ({ ...r })); },
    getDoc: async (id: number) => docs.get(id),
    deleteDoc: async (kb: string, id: number) => { docs.delete(id); rows.set(kb, rows.get(kb)!.filter((r) => r.doc_id !== id)); },
  } as unknown as KnowledgeRepository;
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const payload = JSON.parse(String(init.body));
    if (url === 'https://embed.example.org/v1/embeddings') {
      state.embed++;
      state.onEmbed();
      return Response.json({ data: [{ index: 0, embedding: [1, 0] }], usage: { total_tokens: 7 } });
    }
    assert.equal(url, 'https://rank.example.org/v1/rerank');
    const documents = payload.documents as string[];
    inputs.push(documents);
    state.onRank();
    if (state.fail) throw new Error('upstream-private');
    const results = documents.map((_text, i) => ({ index: state.corrupt ? 0 : i, relevance_score: (i + 1) / documents.length }));
    return Response.json({ results: results.reverse(), usage: { total_tokens: 199 } });
  });
  const kb = new KbService(store, {} as AppConfig, repository);
  return { kb, docs, rows, add, inputs, state, credential, off, route };
}

test('one query embedding serves both comparison panels and optional rerank, without score substitution', async (t) => {
  const f = fixture(t);
  assert.equal((await f.kb.listBases())[0]!.keyword_index.status, 'lazy');
  const got = await f.kb.compare('main', question, 5, 0.35, { ...hybrid, rerank });
  assert.equal(f.state.embed, 1);
  assert.equal(f.inputs.length, 1);
  assert.deepEqual(got.vector.hits.map((r) => r.doc_id), [1, 3]);
  assert.deepEqual(got.hybrid.hits.map((r) => r.doc_id), [1, 2, 3]);
  assert.deepEqual(got.rerank!.hits.map((r) => r.doc_id), [3, 2, 1]);
  assert.equal(got.rerank?.hits[0]?.score, 0.82);
  assert.equal(got.rerank?.hits[0]?.rerank_score, 1);
  assert.equal(got.hybrid.hits[1]?.keyword_rank, 1);
  assert.equal(got.hybrid.hits[1]?.vector_rank, undefined);
  assert.equal(got.hybrid.hits[1]?.score, 0.1);
  assert.equal(got.hybrid.hits[1]?.fusion_score, 1 / 61);
  assert.equal(got.embedding_tokens, 7);
  assert.equal(got.rerank?.rerank_tokens, 199);
  assert.equal(got.keyword_index.status, 'ready');
  assert.equal((await f.kb.listBases())[0]!.keyword_index.chunks, 3);
  assert.doesNotMatch(JSON.stringify(got), /private|example.org|api_key|credential|embedding":/);
  const initial = await f.kb.searchMulti(['main'], question, 5, 0.35);
  assert.deepEqual(initial.map((r) => r.doc_id), [1, 3]);
  assert.ok(initial.every((r) => !('keyword_rank' in r || 'rerank_score' in r)));
  assert.equal(f.inputs.length, 1);
});

test('rerank on the vector branch is opt-in and never backfills weak vector hits', async (t) => {
  const f = fixture(t);
  const got = await f.kb.compare('main', question, 5, 0.35, { retrieval: 'vector', rerank });
  assert.deepEqual(got.rerank?.hits.map((r) => r.doc_id), [3, 1]);
  assert.equal(f.inputs[0]?.length, 2);
  assert.doesNotMatch(f.inputs.flat().join(), /E_CASE_409/);
  const single = await f.kb.compare('main', question, 5, 0.9, { retrieval: 'vector', rerank });
  const none = await f.kb.compare('main', question, 5, 1, { retrieval: 'vector', rerank });
  assert.equal(single.rerank?.reason, 'single_candidate');
  assert.equal(none.rerank?.reason, 'no_candidates');
  assert.equal(f.inputs.length, 1);
});

test('multiple bases share one prefix and one provider call, the tail stays ordered and unavailable bases stay isolated', async (t) => {
  const f = fixture(t);
  for (let i = 4; i <= 25; i++) f.add(i, '操作须知 ' + i, 0.95 - i / 100, i % 2 ? 'main' : 'other');
  f.add(30, 'E_CASE_409 禁用内容', 1, 'hidden');
  f.off.add('hidden');
  const ids = ['main', 'other', 'hidden', 'main', 'missing'];
  const baseline = await f.kb.searchMulti(ids, question, 20, 0.35, hybrid);
  const result = await f.kb.searchMulti(ids, question, 20, 0.35, { ...hybrid, rerank });
  assert.equal(result.length, 20);
  assert.deepEqual(result.map((h) => h.doc_id), [...baseline.slice(0, 8).reverse(), ...baseline.slice(8)].map((h) => h.doc_id));
  assert.equal(f.inputs.length, 1);
  assert.equal(f.inputs[0]?.length, 8);
  assert.equal(f.state.embed, 4);
  assert.doesNotMatch(JSON.stringify([result, f.inputs]), /禁用内容/);
  const larger = await f.kb.searchForAgent(ids, question, 8, 0.35, 3, { ...hybrid, rerank: { ...rerank, candidates: 20 } });
  assert.equal(f.inputs[1]?.length, 20);
  assert.equal(larger.status, 'partial');
  assert.equal(larger.documents.length, 3);
  assert.equal(larger.truncated, true);
});

test('bad, disabled, missing or wrong-kind ranker preserves order, reports fallback and exposes no service error text', async (t) => {
  const f = fixture(t);
  for (const failure of ['bad', 'offline', 'disabled', 'wrong', 'unknown']) {
    f.state.corrupt = failure === 'bad'; f.state.fail = failure === 'offline';
    f.credential.enabled = failure !== 'disabled'; f.credential.kind = failure === 'wrong' ? 'chat' : 'rerank';
    const got = await f.kb.compare('main', question, 3, 0.35, { ...hybrid, rerank: {
      ...rerank, credential: failure === 'unknown' ? 'unknown' : 'rank',
    } });
    assert.deepEqual(got.rerank?.hits, got.hybrid.hits);
    assert.equal(got.rerank?.reason, failure === 'bad' ? 'invalid_response' : failure === 'offline' ? 'failed' : 'credential_unavailable');
    assert.doesNotMatch(JSON.stringify(got), /private|example.org/);
  }
  assert.equal(f.inputs.length, 2);
});

test('updated, removed or wrong-library text cannot reach a reranker or be served after a concurrent change', async (t) => {
  const f = fixture(t);
  f.add(4, '旧文档正文', 0.76);
  f.add(5, '跨库样例', 0.9);
  f.docs.get(2)!.status = 'embedding';
  f.docs.get(4)!.content = '新文档正文';
  f.docs.get(5)!.kb_id = 'other';
  f.state.onRank = () => { f.docs.delete(1); };
  const got = await f.kb.searchMulti(['main'], question, 5, 0.35, { ...hybrid, rerank });
  assert.equal(f.inputs.length, 1);
  assert.equal(f.inputs[0]?.length, 2);
  assert.doesNotMatch(f.inputs.flat().join(), /E_CASE_409|旧文档正文|跨库样例/);
  assert.deepEqual(got.map((h) => h.doc_id), [3]);
  assert.equal((await f.kb.listBases())[0]?.keyword_index.status, 'lazy');
});

test('disabling a library in-flight suppresses even a failed reranker fallback', async (t) => {
  const f = fixture(t);
  f.state.onRank = () => { f.off.add('main'); };
  f.state.fail = true;
  const got = await f.kb.searchForAgent(['main'], question, 8, 0.35, 3, { ...hybrid, rerank });
  assert.deepEqual(got.documents, []);
  assert.equal(got.status, 'unavailable');
});

test('on-demand reads bypass the native vector cache and see the new revision, deletion clears both caches', async (t) => {
  const f = fixture(t);
  const first = await f.kb.searchForAgent(['main'], question, 8, 0.35, 3, hybrid);
  const second = await f.kb.searchForAgent(['main'], question, 8, 0.35, 3, hybrid);
  assert.deepEqual(first, second);
  assert.equal(f.state.read, 2);
  assert.equal(first.documents[1]!.summary, f.docs.get(2)!.content);
  await f.kb.searchMulti(['main'], question, 5, 0.35, hybrid);
  await f.kb.searchMulti(['main'], question, 5, 0.35, hybrid);
  assert.equal(f.state.read, 3);
  await f.kb.deleteDoc('main', 2);
  assert.equal((await f.kb.listBases())[0]?.keyword_index.status, 'lazy');
  assert.deepEqual((await f.kb.searchMulti(['main'], question, 5, 0.35, hybrid)).map((r) => r.doc_id), [1, 3]);
  assert.equal(f.state.read, 4);
});

test('native snippets and whole documents respect ranking, keep references aligned, and audit only aggregate use', async (t) => {
  const f = fixture(t);
  for (const mode of ['chunk', 'doc']) {
    const events: Array<[string, unknown]> = [];
    f.route.knowledge!.inject = mode;
    const result = await injectKnowledgeContext({ route: f.route, metadata: {}, fullInput: question, requestId: 'r1',
      dispatchInput: 'query', kbService: f.kb, audit: async (event, detail) => { events.push([event, detail]); } });
    assert.deepEqual(result.kbRefs?.map((r) => r.doc_id), [3, 2, 1]);
    assert.match(result.dispatchInput, /E_CASE_409/);
    assert.doesNotMatch(result.dispatchInput, /相关度0\./);
    assert.equal(events[0]![0], 'kb_retrieval');
    const usage = events[0]![1] as KnowledgeRankingStats;
    assert.equal(usage.reranked, 3);
    assert.equal(usage.rerank_tokens, 199);
    assert.equal(usage.embedding_tokens, 7);
    assert.doesNotMatch(JSON.stringify(events), /E_CASE_409|private|联系信息|example.org/);
  }
});

test('live route and caller grants are checked before disclosure and before returning data', async (t) => {
  const f = fixture(t);
  const request = () => f.kb.searchMulti(['main'], question, 5, 0.35, { ...hybrid, rerank, routeKey: f.route.route_key });
  f.state.onEmbed = () => { f.route.enabled = false; };
  await assert.rejects(request, /scope changed/);
  assert.equal(f.inputs.length, 0);
  f.route.enabled = true;
  f.state.onEmbed = () => {};
  await assert.rejects(f.kb.searchForAgent(['main'], question, 8, 0.35, 3,
    { ...hybrid, rerank, stillAllowed: async () => false }), /scope changed/);
  assert.equal(f.inputs.length, 0);
  f.state.onRank = () => { f.route.knowledge = { kb_ids: ['other'], ...hybrid, rerank }; };
  await assert.rejects(request, /scope changed/);
  assert.equal(f.inputs.length, 1);
});

test('scope selection gates every provider and final fallback, even on a vector-only route', async t => {
  const f = fixture(t);
  f.add(11, '仅用于系统乙的内容', 0.999, 'second');
  const cfg = { kb_ids: ['main', 'second'], scopes: [
    { label: '系统甲', kb_ids: ['main'] }, { label: '系统乙', kb_ids: ['second'] },
  ] };
  f.route.knowledge = cfg;
  const run = () => injectKnowledgeContext({ route: f.route, metadata: {}, fullInput: '系统甲如何修改联系信息？', requestId: 'r1',
    dispatchInput: 'query', kbService: f.kb });
  const result = await run();
  assert.ok(result.kbRefs?.length);
  assert.ok(result.kbRefs?.every(r => r.kb_id === 'main' && r.source_label === '系统甲' && r.revision?.length === 64));
  assert.equal(f.state.embed, 1);
  assert.equal(f.inputs.length, 0);
  f.off.add('main');
  assert.equal((await run()).kbRefs, undefined);
  assert.equal(f.state.embed, 1);
  f.off.clear();
  f.route.knowledge = { ...cfg, ...hybrid, rerank };
  f.state.onEmbed = () => { f.route.knowledge = { ...cfg, ...hybrid, rerank, scopes: [] }; };
  assert.equal((await run()).kbRefs, undefined);
  assert.equal(f.inputs.length, 0);
});

test('an earlier passage must still exist after a second independent search', async t => {
  const f = fixture(t);
  f.add(11, '另一套指南', 0.9, 'second');
  f.route.knowledge = { kb_ids: ['main', 'second'], scopes: [
    { label: '系统甲', kb_ids: ['main'] }, { label: '系统乙', kb_ids: ['second'] },
  ] };
  f.state.onEmbed = () => { if (f.state.embed === 2) f.docs.delete(1); };
  const result = await injectKnowledgeContext({ route: f.route, metadata: {}, fullInput: '系统甲怎么订阅？系统乙怎么退订？',
    requestId: 'r1', dispatchInput: 'query', kbService: f.kb });
  assert.equal(f.state.embed, 2);
  assert.equal(result.kbRefs, undefined);
  assert.doesNotMatch(result.dispatchInput, /订阅说明|另一套指南/);
});
