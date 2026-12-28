import assert from 'node:assert/strict';
import test from 'node:test';
import {
  checkComparison, comparisonNotice, comparisonPayload, enabledRankers, keywordState, rankChange,
  rankerModels, readRerank, serializeRerank, validRankerModel, type RetrievalPanel,
} from './knowledge-retrieval';

const config = { credential: 'rank-test', model: 'example/reranker', candidates: 20 as const };
const credentials = [
  { name: config.credential, enabled: true, kind: 'rerank', default_model: config.model,
    base_url: 'https://dashscope.aliyuncs.com/compatible-mode/v1', api_key: 'not-for-payload' },
  { name: 'disabled', enabled: false, kind: 'rerank' },
  { name: 'unknown', kind: 'rerank' },
  { name: 'chat', enabled: true, kind: 'chat' },
  { name: 'embedding', enabled: true, kind: 'embedding' },
  { name: 'both', enabled: true, kind: 'both' },
];

test('only explicit, enabled rerank credentials are selectable and the default model stays first', () => {
  const choices = enabledRankers(credentials);
  assert.deepEqual(choices.map(c => c.name), ['rank-test']);
  assert.ok(!('api_key' in choices[0]!));
  assert.equal(rankerModels(choices[0])[0], config.model);
  assert.ok(rankerModels(choices[0]).includes('qwen3-rerank'));
  assert.deepEqual(rankerModels({ name: 'custom', default_model: 'local/model' }), ['local/model']);
  for (const c of credentials.slice(1)) {
    assert.throws(() => serializeRerank({ ...config, credential: c.name }, credentials), /重排凭证/);
  }
});

test('legacy and invalid settings do not activate reranking when re-saved', () => {
  for (const raw of [undefined, false, {}, { ...config, candidates: '8' }, { ...config, extra: true },
    { ...config, credential: 'https://example.com/' }, { ...config, model: 'two words' }]) {
    assert.equal(serializeRerank(readRerank(raw), credentials), undefined);
  }
  const draft = readRerank(config);
  assert.deepEqual(serializeRerank(draft, credentials), config);
  draft.candidates = 0;
  assert.equal(serializeRerank(draft, credentials), undefined);
  for (const model of ['', '  ', 'foo bar', 'a\u0000b', 'a\u0085b', 'a'.repeat(129)]) {
    assert.throws(() => serializeRerank({ ...config, model }, credentials), /模型/);
  }
  assert.equal(validRankerModel('a'.repeat(128)), true);
  assert.equal(validRankerModel('a'.repeat(65), 64), false);
});

test('comparison sends only the selected options and enforces permission, query and numeric limits', () => {
  const form = { query: '  示例问题  ', top_k: 5, min_score: 0.35, retrieval: 'hybrid' as const, rerank: readRerank() };
  const expected = { query: '示例问题', compare: true, top_k: 5, min_score: 0.35 };
  assert.deepEqual(comparisonPayload(form, [], false), expected);
  for (const retrieval of ['vector', 'hybrid'] as const) {
    const on = { ...form, retrieval, rerank: readRerank(config) };
    assert.deepEqual(comparisonPayload(on, credentials, true), { ...expected, retrieval, rerank: config });
    assert.throws(() => comparisonPayload(on, credentials, false), /权限/);
    on.rerank.candidates = 0;
    assert.deepEqual(comparisonPayload(on, [], false), expected);
  }
  for (const patch of [{ query: '  ' }, { query: 'a'.repeat(2001) }, { top_k: 0 }, { top_k: 1.2 },
    { top_k: 21 }, { min_score: -1 }, { min_score: NaN }, { min_score: 1.01 }]) {
    assert.throws(() => comparisonPayload({ ...form, ...patch }, [], false));
  }
  assert.doesNotThrow(() => comparisonPayload({ ...form, top_k: 20, min_score: 0 }, [], false));
});

test('results keep sequence zero, distinct document IDs, missing tokens and explicit fallbacks', () => {
  const a = { doc_id: 1, title: '同名', content: 'a', seq: 0, score: 0 };
  const b = { ...a, doc_id: 2 };
  const vector: RetrievalPanel = { hits: [a, b], elapsed_ms: 1, candidate_count: 2 };
  const result = { vector, hybrid: vector, keyword_index: { status: 'ready' as const, chunks: 42 } };
  assert.equal(checkComparison(result, false), result);
  assert.throws(() => checkComparison(result, true));
  assert.throws(() => checkComparison(undefined, false));
  assert.equal(rankChange(a, 0, vector), '');
  assert.equal(rankChange(b, 0, vector), '↑ 1');
  assert.equal(rankChange({ ...a, seq: 1 }, 1, vector), '新入选');
  assert.match(keywordState(result.keyword_index), /42/);
  assert.match(comparisonNotice('single_candidate'), /跳过/);
  assert.match(comparisonNotice('timeout'), /原顺序/);
  assert.match(comparisonNotice('keyword_limit'), /向量/);
  assert.equal(comparisonNotice(), '');
});
