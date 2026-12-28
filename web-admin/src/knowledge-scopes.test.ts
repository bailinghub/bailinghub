import test from 'node:test';
import assert from 'node:assert/strict';
import { planKnowledgeScope, validateKnowledgeScopes } from '../../src/core/config/knowledge-scope';
import {
  checkRouteComparison, newScope, readScopes, routePreviewPayload, savedKnowledgeRoute, serializeScopes,
  type RouteComparison, type ScopePanel,
} from './knowledge-scopes';

const ids = ['shipping', 'returns', 'shared'];
const scopes = [
  { label: '配送', aliases: ['物流', 'Dispatch'], kb_ids: ['shipping', 'shared'] },
  { label: '退货', aliases: ['退回'], kb_ids: ['returns', 'shared'] },
];

test('a saved scope roundtrips without UI fields or mutation, unconfigured routes omit scopes', () => {
  assert.equal(serializeScopes(readScopes(), ids), undefined);
  assert.equal(serializeScopes(readScopes([]), ids), undefined);
  const drafts = readScopes(scopes)!;
  assert.deepEqual(serializeScopes(drafts, ids), scopes);
  drafts[0]!.aliases.push('物流', ' ＤＩＳＰＡＴＣＨ ', '配送');
  assert.deepEqual(serializeScopes(drafts, ids), scopes);
  assert.equal(scopes[0]!.aliases.length, 2);
  drafts[1]!.kb_ids.splice(0, 1);
  assert.deepEqual(scopes[1]!.kb_ids, ['returns', 'shared']);
  assert.deepEqual(serializeScopes(readScopes([{ label: '配送', aliases: ['甲，乙'], kb_ids: ['shipping'] }]), ids)?.[0]?.aliases, ['甲，乙']);
});

test('a form edit cannot silently expand, discard, or repair invalid scopes', () => {
  const drafts = readScopes(scopes)!;
  for (const selected of [[], ['shared'], ['returns', 'shared']]) {
    assert.throws(() => serializeScopes(drafts, selected), /shipping/);
    assert.deepEqual(serializeScopes(drafts, ids), scopes);
  }
  assert.throws(() => serializeScopes([newScope()], ids), /至少/);
  assert.throws(() => serializeScopes([{ ...drafts[0]!, kb_ids: ['shipping', 'shipping'] }], ids), /重复/);
  for (const raw of [null, 'unknown', [{ ...scopes[0], aliases: 'bad' }], [{ ...scopes[0], other: 'legacy' }]]) {
    assert.throws(() => serializeScopes(readScopes(raw), ids), /无法安全保存/);
  }
});

test('scope limits, unsafe markers and normalized conflicts match server validation', () => {
  const drafts = readScopes(scopes)!;
  const first = drafts[0]!, last = drafts[1]!;
  for (const label of ['', ' ', 'a'.repeat(41), '配送 [2]', '来源 #1', '【3】资料', '服务\u200b', '标题\n尾行', '~~~', '<html>']) {
    assert.throws(() => serializeScopes([{ ...first, label }], ids));
  }
  for (const alias of ['配送', '物流', 'ＤＩＳＰＡＴＣＨ', 'dISPATCH', '  Dispatch ']) {
    assert.throws(() => serializeScopes([first, { ...last, aliases: [alias] }], ids), /第 1 组/);
  }
  assert.throws(() => serializeScopes([{ ...first, label: 'Alpha Beta' }, { ...last, aliases: ['Ａlpha　 beta'] }], ids));
  const full = Array.from({ length: 16 }, (_, i) => ({
    ...newScope(), label: '范围' + i,
    aliases: Array.from({ length: 16 }, (_, j) => '别名-' + i + '-' + j), kb_ids: ['shared'],
  }));
  assert.equal(validateKnowledgeScopes(serializeScopes(full, ids), ids), null);
  assert.throws(() => serializeScopes([...full, newScope()], ids), /16/);
  assert.throws(() => serializeScopes([{ ...first, aliases: [...full[0]!.aliases, 'more'] }], ids), /16/);
});

test('the serialized groups select shared libraries without leaking the other group into an independent question', () => {
  const config = { kb_ids: ids, scopes: serializeScopes(readScopes(scopes), ids) };
  const plan = planKnowledgeScope(config, '物流进度怎么查？退回流程有哪些？');
  assert.equal(plan.mode, 'split');
  assert.deepEqual(plan.parts.map(p => p.kb_ids), scopes.map(s => s.kb_ids));
  assert.equal(planKnowledgeScope(config, '配送和退货有哪些区别？').mode, 'union');
  assert.equal(planKnowledgeScope(config, '退货还是配送？').mode, 'clarify');
  assert.deepEqual(planKnowledgeScope(config, '物流进度怎么查？').kb_ids, ['shipping', 'shared']);
  assert.deepEqual(planKnowledgeScope(config, '进度怎么查？').kb_ids, ids);
});

test('route preview sends only the saved key and trimmed question, requires permission for reranking', () => {
  const row = { route_key: 'orders', enabled: true, knowledge: { kb_ids: ids, scopes, rerank: { model: 'model' } } };
  const route = savedKnowledgeRoute(row)!;
  assert.deepEqual(route.labels, ['配送', '退货']);
  assert.deepEqual(routePreviewPayload(route, '  物流  ', true), { route_key: 'orders', query: '物流' });
  assert.throws(() => routePreviewPayload(route, '物流', false), /权限/);
  assert.throws(() => routePreviewPayload(undefined, '物流', true), /路由/);
  for (const input of [' ', 'x'.repeat(2001)]) assert.throws(() => routePreviewPayload(route, input, true));
  assert.equal(savedKnowledgeRoute({ ...row, enabled: false }), undefined);
  assert.equal(savedKnowledgeRoute({ ...row, knowledge: {} }), undefined);
  const legacy = savedKnowledgeRoute({ ...row, knowledge: { kb_id: 'shipping' } });
  assert.deepEqual(legacy?.ids, ['shipping']);
  assert.doesNotThrow(() => routePreviewPayload(legacy, '物流', false));
});

test('discard mismatched routes, broken source numbering or wrong subquestion pointers', () => {
  const hit = { seq: 1, doc_id: 8, kb_id: 'shipping', title: '手册', snippet: '预览', score: 0 };
  const panel: ScopePanel = { hits: [hit], elapsed_ms: 5, reranked: 0, failed_bases: 0 };
  const response: RouteComparison = {
    route_key: 'orders', mode: 'split', inject: 'chunk', labels: ['配送', '退货'], kb_ids: ids, excluded_kb_ids: [],
    parts: scopes.map(s => ({ query: s.label, labels: [s.label], kb_ids: s.kb_ids })),
    baseline: panel, scoped: { ...panel, hits: [{ ...hit, part: 1 }] }, reused: false,
  };
  assert.equal(checkRouteComparison(response, 'orders'), response);
  assert.throws(() => checkRouteComparison(response, 'other'));
  for (const patch of [{ seq: 0 }, { part: 0 }, { part: 3 }, { part: 2 }, { kb_id: 'other' }, { score: NaN }]) {
    assert.throws(() => checkRouteComparison({ ...response, scoped: { ...panel, hits: [{ ...hit, ...patch }] } }, 'orders'));
  }
});

test('answer comparison rejects stale route, swapped columns, unknown citation and out-of-scope hits', async () => {
  const { checkAnswerComparison } = await import('./knowledge-scopes');
  const response = {
    route_key: 'r', saved_policy: 'preferred', mode: 'single', labels: ['个人版'], kb_ids: ['active'], parts: [],
    scoped: { elapsed_ms: 5, reranked: 1, failed_bases: 0, hits: [{ seq: 1, kb_id: 'active', doc_id: 5, title: 'A', snippet: 'B', score: .7 }] },
    answers: ['reference', 'preferred', 'strict'].map(policy => ({ policy, ok: true, text: 'C [1]', cited: [1], invalid: [], elapsed_ms: 2 })),
    answer_ms: 3,
  } as import('./knowledge-scopes').AnswerComparison;
  assert.equal(checkAnswerComparison(response, 'r'), response);
  assert.throws(() => checkAnswerComparison(response, 'other'));
  assert.throws(() => checkAnswerComparison({ ...response, answers: response.answers.slice().reverse() }, 'r'));
  assert.throws(() => checkAnswerComparison({ ...response, kb_ids: ['other'] }, 'r'));
  response.answers[1]!.cited = [3];
  assert.throws(() => checkAnswerComparison(response, 'r'));
});
