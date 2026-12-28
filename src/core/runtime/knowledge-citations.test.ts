import test from 'node:test';
import assert from 'node:assert/strict';
import { knowledgeCitations, withoutHistoricalCitations, chatKnowledgeReferences } from './knowledge-citations';

test('citation markers are local to an answer, never fabricated from a link, a code example or an unknown ID', () => {
  const text = ['步骤 [2][1]。验证 [1, 2]。[45] [0] [45]', '![3](asset) [3](url) \\[3] `[3]`', '```json', '[3]', '```'].join('\n');
  const refs = [{ seq: 1 }, { seq: 2 }, { seq: 3 }];
  assert.deepEqual(knowledgeCitations(text, refs), { cited: [2, 1], invalid: [45, 0] });
  assert.deepEqual(knowledgeCitations('[2][3]', [...refs, { seq: 3 }]), { cited: [2], invalid: [3] });
  const turn = withoutHistoricalCitations(text);
  assert.doesNotMatch(turn, /\[1|\[2|\[45/);
  assert.match(turn, /!\[3\]\(asset\)/);
  assert.match(turn, /`\[3\]`/);
});

test('only display fields are projected, history never hydrates old excerpts from storage', () => {
  const refs = [{ seq: 2, title: '指南', score: 0.8, doc_id: 432, snippet: '片段', source_label: '标准版',
    kb_id: 'internal', revision: 'private', chunk_seq: 42 }];
  const view = { seq: 2, title: '指南', score: 0.8, source_label: '标准版', cited: true };
  assert.deepEqual(chatKnowledgeReferences('操作 [2]', refs), { references: [{ ...view, snippet: '片段' }] });
  assert.deepEqual(chatKnowledgeReferences('操作 [1][2]', refs, true), { references: [view], invalid_citations: [1] });
  assert.deepEqual(chatKnowledgeReferences('普通数组[2]', undefined), {});
});
