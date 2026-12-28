import assert from 'node:assert/strict';
import test from 'node:test';
import { buildLexicalIndex } from './kb-lexical';

const row = (content: string, title = '') => ({ title, content });

test('lexical retrieval matches Chinese headings, exact identifiers and their components', async () => {
  const index = await buildLexicalIndex([
    row('错误码 USAGE_ACCOUNT_FORBIDDEN。', '订单查询'),
    row('错误码 USAGE_ACCOUNT_MISSING。', '上传失败'),
    row('调用 v2.4 的 foo-bar，可按路径 /usage/v2 访问。'),
  ]);
  assert.ok(index && index.weight > 0);
  const ids = (q: string) => index.search(q, 20).map(hit => hit.index);
  assert.deepEqual(ids('查询订单'), [0]);
  assert.deepEqual(ids('ｕｓａｇｅ＿ａｃｃｏｕｎｔ＿ｆｏｒｂｉｄｄｅｎ'), [0, 1, 2]);
  assert.equal(ids('usage_account_missing')[0], 1);
  assert.deepEqual(ids('forbidden'), [0]);
  assert.deepEqual(ids('V2.4 foo-bar'), [2]);
  assert.deepEqual(ids('/usage/v2').slice(0, 1), [2]);
  assert.deepEqual(ids('无关词汇 ⛅️'), []);
});

test('BM25 saturates repeated terms, normalizes length, and orders tied rows by input position', async () => {
  const index = await buildLexicalIndex([row('alpha beta'), row('alpha alpha'), row('alpha beta'), row('alpha beta one two three')]);
  assert.ok(index);
  const hits = index.search('alpha', 20);
  assert.deepEqual(hits.map(h => h.index), [1, 0, 2, 3]);
  assert.ok(hits.every(h => Number.isFinite(h.score) && h.score > 0));
  assert.equal(hits[1]!.score, hits[2]!.score);
  assert.ok(hits[0]!.score < 2 * hits[1]!.score);
  assert.deepEqual(index.search('alpha alpha alpha', 2), hits.slice(0, 2));
  assert.deepEqual(index.search('alpha', 0), []);
  assert.deepEqual(index.search('alpha', NaN), []);
});

test('Han pairs and identifiers still work when ICU word segmentation is unavailable', async t => {
  t.mock.method(Intl, 'Segmenter', function () { throw new Error('segmentation unavailable'); });
  const index = await buildLexicalIndex([row('退货申请'), row('商品库存 E_ITEM'), row('𠮷野家')]);
  assert.ok(index);
  assert.deepEqual(index.search('库存', 3).map(h => h.index), [1]);
  assert.deepEqual(index.search('E_ITEM', 3).map(h => h.index), [1]);
  assert.deepEqual(index.search('𠮷野', 3).map(h => h.index), [2]);
});

test('empty libraries and non-indexable text give empty hits, not resource failures', async () => {
  for (const rows of [[], [row(''), row('👋 — !!!')]]) {
    const index = await buildLexicalIndex(rows);
    assert.ok(index);
    assert.deepEqual(index.search('anything', 5), []);
  }
  const index = await buildLexicalIndex([row('help')]);
  assert.deepEqual(index?.search('  ?! ', 5), []);
});

test('paged postings keep row identities and yield the event loop during large builds', async () => {
  const rows = Array.from({ length: 2100 }, () => row('alpha beta'));
  rows.push(row('alpha beta delta'));
  let yielded = false;
  setImmediate(() => { yielded = true; });
  const index = await buildLexicalIndex(rows);
  assert.ok(index && yielded);
  assert.deepEqual(index.search('delta', 1).map(h => h.index), [2100]);
  assert.deepEqual(index.search('alpha', 5).map(h => h.index), [0, 1, 2, 3, 4]);
  assert.ok(index.weight >= 2 * 4096 * 16);
});

test('oversized inputs reject the entire draft instead of leaving a partial library', async () => {
  assert.equal(await buildLexicalIndex(Array(20_001).fill(row('short'))), null);
  assert.equal(await buildLexicalIndex([row('ok'), row('a'.repeat(4096))]), null);
  assert.equal(await buildLexicalIndex([row('ok'), row('ﬃ'.repeat(1500))]), null);
});
