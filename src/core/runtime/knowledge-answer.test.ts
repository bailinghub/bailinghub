import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planKnowledgeScope } from '../config/knowledge-scope';
import { routeKnowledgeConfig } from '../config/route-config';
import { checkStrictAnswer, hostedAnswerInstructions, type AnswerEvidence } from './knowledge-answer';
import { composeKnowledgeContext } from './knowledge-runtime';
import { knowledgeMemoryKey, knowledgePolicyKey } from './knowledge-selection';

const evidence: AnswerEvidence = { policy: 'strict', state: 'available', passages: ['请在订单详情检查发货进度。', '每周一生成上周报告。'] };
const supported = { source: 1, text: '可以在订单详情查看发货进度。', quote: '订单详情检查发货进度' };
const receipts = new Map([['T1', '本单暂未发货。']]);

test('strict delivery checks each quote against the specified source, isolates receipt IDs and drops unverified text', () => {
  const result = checkStrictAnswer(JSON.stringify({ items: [
    supported, { ...supported, source: 2, text: '被拒绝' }, { ...supported, source: 3, text: '被拒绝' },
    { ...supported, quote: '每周一生成上周报告', text: '被拒绝' },
    { ...supported, source: 'T2', quote: '暂未发货', text: '被拒绝' },
    { ...supported, source: 'T1', text: '被拒绝' },
    { ...supported, text: '被拒绝[2]' }, { ...supported, text: '被拒绝\n第二句' },
    { text: '订单还没有发货。', source: 'T1', quote: '暂未发货' },
  ], gap: 'missing' }), evidence, receipts);
  assert.deepEqual([result.accepted, result.rejected, result.receipts], [2, 7, 1]);
  assert.match(result.text, /发货进度。 \[1\]/);
  assert.match(result.text, /业务回执 1/);
  assert.match(result.text, /资料不足/);
  assert.doesNotMatch(result.text, /被拒绝|quote|T1/);
});

test('strict never falls back to raw output and respects a clarification, conflict, outage or missing receipt', () => {
  for (const raw of ['plain text [1]', '{"items":', '{"items":[],"gap":"invalid_private"}', '[]', 'x'.repeat(65_000)]) {
    const out = checkStrictAnswer(raw, evidence, receipts);
    assert.equal(out.accepted, 0);
    assert.equal(out.gap, 'invalid');
    assert.doesNotMatch(out.text, /plain|private|items/);
  }
  for (const gap of ['missing', 'clarify', 'conflict', 'live']) {
    assert.equal(checkStrictAnswer(JSON.stringify({ items: [], gap }), evidence, receipts).gap, gap);
  }
  const empty = JSON.stringify({ items: [], gap: 'none' });
  assert.equal(checkStrictAnswer(empty, { ...evidence, state: 'unavailable', passages: [] }, receipts).gap, 'unavailable');
  assert.equal(checkStrictAnswer(empty, { ...evidence, state: 'clarify', passages: [] }, receipts).gap, 'clarify');
});

test('a single ungrouped knowledge base also separates memory when policy is enabled', () => {
  const cfg = routeKnowledgeConfig({ kb_ids: ['guide'] })!;
  const plan = planKnowledgeScope(cfg, '问题');
  assert.equal(knowledgeMemoryKey(cfg, plan), undefined);
  assert.equal(knowledgePolicyKey(cfg), knowledgePolicyKey({ ...cfg, answer_policy: 'reference' }));
  const preferred = knowledgeMemoryKey({ ...cfg, answer_policy: 'preferred' }, plan);
  assert.ok(preferred);
  assert.notEqual(preferred, knowledgeMemoryKey({ ...cfg, answer_policy: 'strict' }, plan));
  assert.equal(preferred, knowledgeMemoryKey({ ...cfg, answer_policy: 'preferred', show_citations: false }, plan));
});

test('preferred isolates stale answers and distinguishes no hits, backend failures, partial results and actual passages', () => {
  const cfg = routeKnowledgeConfig({ kb_ids: ['guide'], answer_policy: 'preferred' })!;
  const plan = planKnowledgeScope(cfg, '问题');
  const input = { currentTurnInput: '问题', dispatchInput: '历史答案 [8]\n问题' };
  const empty = composeKnowledgeContext(input, cfg, plan, { hits: [], missing: [1] }, true);
  const failed = composeKnowledgeContext(input, cfg, plan, null, true);
  assert.equal(empty.answerEvidence?.state, 'empty');
  assert.equal(failed.answerEvidence?.state, 'unavailable');
  assert.doesNotMatch(empty.dispatchInput + failed.dispatchInput, /历史答案/);
  assert.match(hostedAnswerInstructions(failed.answerEvidence!), /检索服务不可用/);
  const full = '背景'.repeat(80) + '正文末尾的条件';
  const selection = { missing: [2], hits: [{ kb_id: 'guide', title: '标题', content: full, score: .99, doc_id: 4 }] };
  const partial = composeKnowledgeContext(input, cfg, plan, selection, true);
  assert.equal(partial.answerEvidence?.state, 'partial');
  assert.match(partial.answerEvidence!.passages[0]!, /正文末尾/);
  assert.doesNotMatch(JSON.stringify(partial.kbRefs), /正文末尾/);
  assert.match(composeKnowledgeContext(input, cfg, plan, selection, false).dispatchInput, /优先依据/);
});

test('strict rejects extra numbers and reports a conflict before listing divergent facts', () => {
  const quote = '最迟 15 天答复';
  const claims = ['15 天答复', '最迟 5 天答复', '最迟 1.5 天答复', '15% 可答复', '15 天答复，保留 １ 年'];
  const out = checkStrictAnswer(JSON.stringify({ items: claims.map(text => ({ source: 1, quote, text })), gap: 'conflict' }),
    { ...evidence, passages: [quote, '最迟 16 天答复'] }, receipts);
  assert.equal(out.accepted, 1);
  assert.equal(out.rejected, 4);
  assert.match(out.text, /^现有资料的说法有冲突/);
});
