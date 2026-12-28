import { test } from 'node:test';
import assert from 'node:assert/strict';
import { type IndexRow, KeywordCache, vectorCandidates, mergeRecall } from './kb-ranking';
import { KEYWORD_ROW_LIMIT } from './kb-lexical';

const row = (id: number, title: string): IndexRow => ({
  id, doc_id: id, title, content: '普通文档', seq: 0, vec: new Float32Array([1, 0]),
});
const base = { kb_id: 'demo', enabled: true };

test('a cache rebuild cannot publish or return a snapshot invalidated while callers wait', async () => {
  const cache = new KeywordCache();
  const rows = Array.from({ length: 150 }, (_, i) => row(i, '文档 ' + i));
  const first = cache.get('demo', rows);
  const joined = cache.get('demo', rows.slice());
  cache.invalidate('demo');
  assert.deepEqual(await Promise.all([first, joined]), [null, null]);
  assert.equal(cache.status(base, rows.length).status, 'lazy');
  const index = await cache.get('demo', rows);
  assert.equal(cache.status(base, rows.length).status, 'ready');
  assert.equal(await cache.get('demo', rows.slice()), index);
  const changed = rows.slice();
  changed[1] = row(1, 'E_CONFLICT');
  const rebuilt = await cache.get('demo', changed);
  assert.notEqual(rebuilt, index);
  assert.equal(rebuilt?.search('E_CONFLICT', 1)[0]?.index, 1);
  assert.equal(cache.status({ ...base, enabled: false }, 150).status, 'disabled');
  assert.equal(cache.status(base, 0).status, 'empty');
});

test('oversize and busy indexes fall back without queuing full snapshots or mixing incompatible scores', async () => {
  const cache = new KeywordCache();
  const rows = Array.from({ length: 140 }, (_, i) => row(i, '说明 ' + i));
  const active = [cache.get('a', rows), cache.get('b', rows)];
  assert.equal(await cache.get('demo', rows), null);
  assert.equal(cache.status(base, rows.length).status, 'lazy');
  await Promise.all(active);
  assert.ok(await cache.get('demo', rows));
  const huge = new Array<IndexRow>(KEYWORD_ROW_LIMIT + 1).fill(rows[0]!);
  assert.equal(await cache.get('demo', huge), null);
  assert.equal(cache.status(base, huge.length).status, 'limited');
  const query = new Float32Array([1, 0]);
  const full = vectorCandidates('a', rows.slice(0, 2), query, .5).fuse([{ index: 1, score: 10 }]);
  const limited = vectorCandidates('b', rows.slice(2, 3), query, .5).fuse(null);
  const merged = mergeRecall([full, limited]);
  assert.equal(merged.limited, true);
  assert.deepEqual(merged.hybrid, merged.vector);
  assert.equal(merged.vector.length, 3);
  assert.ok(merged.hybrid.every(hit => hit.fusion_score === undefined));
});
