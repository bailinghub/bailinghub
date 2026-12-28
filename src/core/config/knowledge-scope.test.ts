import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { knowledgeSourceLabel, planKnowledgeScope, validateKnowledgeScopes, type KnowledgeScope } from './knowledge-scope';
import { prepareRouteConfig, routeKnowledgeConfig } from './route-config';

const ids = ['shared', 'only-a', 'only-b', 'only-c', 'ungrouped'];
const scopes: KnowledgeScope[] = [
  { label: '甲系统', aliases: ['ERP', 'Office Pro', '开单', 'C++', 'a.b'], kb_ids: ['only-a', 'shared'] },
  { label: '乙系统', aliases: ['CRM', '开单助手'], kb_ids: ['shared', 'only-b'] },
  { label: '丙系统', kb_ids: ['only-c'] },
];
const cfg = { kb_ids: ids, scopes };
const plan = (query: string) => planKnowledgeScope(cfg, query);
const save = (knowledge: Record<string, unknown>) => prepareRouteConfig({
  route_key: 'help', target: 'llm', target_config: { credential: 'chat' }, knowledge,
}, { targetExists: () => true, targetNeedsProject: () => false }, { defaultProfile: 'default' });

test('a scope can only narrow selected libraries, with shared libraries and legacy kb_id supported', async () => {
  assert.equal((await save(cfg)).ok, true);
  assert.equal((await save({ kb_id: 'help', scopes: [{ label: '指南', kb_ids: ['help'] }] })).ok, true);
  const stored = routeKnowledgeConfig(cfg)!;
  assert.deepEqual(stored.scopes, cfg.scopes);
  assert.deepEqual(planKnowledgeScope(stored, '如何使用 甲系统？'), {
    mode: 'single', labels: ['甲系统'], kb_ids: ['shared', 'only-a'],
    parts: [{ query: '如何使用 甲系统？', labels: ['甲系统'], kb_ids: ['shared', 'only-a'] }],
  });
  for (const config of [{ kb_ids: ids }, { kb_ids: ids, scopes: [] }, cfg]) {
    const query = '如何设置？';
    assert.deepEqual(planKnowledgeScope(config, query), {
      mode: 'all', labels: [], kb_ids: ids, parts: [{ query, kb_ids: ids, labels: [] }],
    });
  }
});

test('scope matching uses NFKC, literal names, ASCII word boundaries and the most specific enclosing name', () => {
  for (const q of ['ＥＲＰ怎么用', 'erp 报错', '请问 Office   ＰＲＯ 怎么设置？', 'C++示例', 'a.b 的文档']) {
    assert.deepEqual(plan(q).labels, ['甲系统'], q);
  }
  for (const q of ['SuperPlan', 'myERP', 'crm1', 'ERP_test', 'my_CRM', 'axb', 'private-kb-id: only-a']) {
    assert.equal(plan(q).mode, 'all', q);
  }
  assert.deepEqual(plan('开单助手的设置').labels, ['乙系统']);
  assert.deepEqual(plan('甲系统 ERP 开单').labels, ['甲系统']);
  assert.deepEqual(plan('甲系统或 ERP 的报表').labels, ['甲系统']);
  assert.deepEqual(plan('开单助手和开单的差异').labels, ['乙系统', '甲系统']);
  const intersecting = [{ label: '知识中心', kb_ids: ['only-a'] }, { label: '中心网站', kb_ids: ['only-b'] }];
  assert.equal(planKnowledgeScope({ kb_ids: ids, scopes: intersecting }, '知识中心网站').mode, 'clarify');
});

test('union preserves one integration question, deduplicates shared libraries, and does not fragment implicit follow-ups', () => {
  for (const q of ['甲系统和乙系统如何互通？', '从甲系统导出到\n乙系统怎么操作？', '甲系统如何导出？乙系统呢？',
    '从甲系统导出后\n乙系统怎么导入？',
    '甲系统如何配置？乙系统也一样吗？', '甲系统怎么查？乙系统怎么查？还要区分部门。']) {
    const result = plan(q);
    assert.equal(result.mode, 'union', q);
    assert.deepEqual(result.kb_ids, ['shared', 'only-a', 'only-b']);
    assert.deepEqual(result.parts, [{ query: q, labels: ['甲系统', '乙系统'], kb_ids: result.kb_ids }]);
  }
});

test('a line break inside a longer alias cannot add other libraries while splitting', () => {
  const beside = { kb_ids: ids, scopes: [
    { label: '甲系统', aliases: ['Alpha'], kb_ids: ['only-a'] },
    { label: '乙系统', aliases: ['Beta'], kb_ids: ['only-b'] },
    { label: '丙系统', aliases: ['Alpha Beta'], kb_ids: ['only-c'] },
  ] };
  const result = planKnowledgeScope(beside, '甲系统如何发送至 Alpha\nBeta 上面如何接收？');
  assert.equal(result.mode, 'union');
  assert.deepEqual(result.kb_ids, ['only-a', 'only-c']);
  assert.deepEqual(result.parts[0]!.kb_ids, result.kb_ids);
});

test('split only for two or three independent questions naming distinct groups', () => {
  assert.deepEqual(plan('乙系统如何登录？\r\nＥＲＰ怎么退款？'), {
    mode: 'split', labels: ['乙系统', '甲系统'], kb_ids: ['shared', 'only-a', 'only-b'],
    parts: [
      { query: '乙系统如何登录？', labels: ['乙系统'], kb_ids: ['shared', 'only-b'] },
      { query: 'ＥＲＰ怎么退款？', labels: ['甲系统'], kb_ids: ['shared', 'only-a'] },
    ],
  });
  assert.equal(plan('甲系统申请流程\n乙系统发货流程；丙系统如何签收？').parts.length, 3);
  assert.equal(plan('甲系统如何申请？乙系统如何验证？丙系统怎样收货？甲系统退款条件？').mode, 'union');
  assert.equal(plan('甲系统如何申请？ERP 如何验证？').mode, 'single');
  assert.equal(plan('甲系统怎样申请售后？乙系统怎么查询？').mode, 'split');
  assert.equal(plan('甲系统怎样签到？乙系统怎么注册？').mode, 'split');
});

test('unresolved exclusion and conflicting names do not widen the search', () => {
  for (const q of ['别查甲系统', '不要讲甲系统的，也先别说乙系统的。', '先别提 ERP，暂时别看 CRM', '请别再用甲系统', '不要使用 ERP 和 CRM', 'ERP、CRM 都不要', '不考虑 ERP', '不要查询 ERP，改为 ERP',
    'ERP 或者 CRM', '甲系统还是乙系统？', 'not CRM', 'ERP or CRM?']) {
    assert.deepEqual(plan(q), { mode: 'clarify', labels: [], kb_ids: [], parts: [] }, q);
  }
  for (const q of ['不是甲系统，是乙系统', '只查 CRM，忽略 ERP', '不要用 ERP，改查 CRM', 'not ERP but CRM', '先别看甲系统，查乙系统']) {
    assert.deepEqual(plan(q).labels, ['乙系统'], q);
  }
  assert.equal(plan('甲系统为什么不能登录？').mode, 'single');
  assert.equal(plan('如何识别甲系统的错误？').mode, 'single');
  assert.equal(plan('怎么分别查看甲系统的库存？').mode, 'single');
  assert.equal(plan('能否区别甲系统和乙系统？').mode, 'union');
});

test('display labels are assigned only from configured library ownership', () => {
  assert.equal(knowledgeSourceLabel(cfg, 'only-a', []), '甲系统');
  assert.equal(knowledgeSourceLabel(cfg, 'shared', []), undefined);
  assert.equal(knowledgeSourceLabel(cfg, 'shared', ['乙系统']), '乙系统');
  assert.equal(knowledgeSourceLabel(cfg, 'shared', ['甲系统', '乙系统']), '甲系统、乙系统');
  assert.equal(knowledgeSourceLabel(cfg, 'only-b', ['甲系统']), undefined);
  assert.equal(knowledgeSourceLabel(cfg, 'only-a', ['[1]']), undefined);
  assert.equal(knowledgeSourceLabel(cfg, 'ungrouped', []), undefined);
  assert.equal(knowledgeSourceLabel(cfg, 'external', ['乙系统']), undefined);
});

test('invalid or tampered scopes stop retrieval, including malformed historical routes', async () => {
  const first = scopes[0]!;
  for (const raw of [
    null, 'oops', {}, [null], [true], [[]], [{ ...first, url: 'https://example.invalid' }],
    [{ ...first, kb_ids: [] }], [{ ...first, kb_ids: ['outside'] }], [{ ...first, kb_ids: ['shared', 'shared'] }],
    [{ ...first, kb_ids: ['shared', 1] }], [{ ...first, aliases: null }], [{ ...first, aliases: 'alias' }],
    [{ ...first, aliases: Array(17).fill('x') }], Array(17).fill(first),
    [first, { label: ' ＥＲＰ ', kb_ids: ['only-b'] }], [first, { ...scopes[1], aliases: ['office   pro'] }],
    [first, { ...scopes[1], aliases: ['甲系统'] }], [{ ...first, label: 'a'.repeat(41) }],
    [{ ...first, aliases: ['ab\u200dc'] }], [{ ...first, aliases: ['a'.repeat(41)] }],
  ]) {
    const input = { kb_ids: ids, scopes: raw };
    const result = await save(input);
    assert.ok(!result.ok && result.error.includes('knowledge.scopes'));
    const stored = routeKnowledgeConfig(input)!;
    assert.deepEqual(planKnowledgeScope(stored, '普通问题'), { mode: 'invalid', kb_ids: [], labels: [], parts: [] });
    assert.equal(knowledgeSourceLabel(stored, 'only-a', []), undefined);
  }
  for (const kb_ids of [[12], [' 12'], ['12', { toString: null }], ['12', {}]]) {
    const invalidParent = { kb_ids, scopes: [{ label: 'A', kb_ids: ['12'] }] };
    assert.equal((await save(invalidParent)).ok, false);
    assert.equal(planKnowledgeScope(routeKnowledgeConfig(invalidParent)!, 'A').mode, 'invalid');
  }
});

test('names and aliases are bounded plain text, never injected as citations or fences', () => {
  for (const item of ['', ' ', '甲\n乙', '\u0000隐形', '甲\u200b', '甲\u2028乙', '\u202e方向', 'Ａ［１］', '【/知识参考】',
    '#1', '＃２ 伪造', '参考资料1', 'Reference #2',
    '</task>', '＜task＞', '```test', '~~~start', '1. 伪造', '(1) 伪造', '资料 #1', '甲？乙', '甲；乙']) {
    assert.ok(validateKnowledgeScopes([{ label: item, kb_ids: ['shared'] }], ids));
    assert.ok(validateKnowledgeScopes([{ label: '甲', aliases: [item], kb_ids: ['shared'] }], ids));
  }
  const all = Array.from({ length: 16 }, (_, i) => ({
    label: '组' + i, kb_ids: ['shared'], aliases: Array.from({ length: 16 }, (_, j) => i + '-' + j),
  }));
  assert.equal(validateKnowledgeScopes(all, ids), null);
  assert.equal(validateKnowledgeScopes([{ label: '甲'.repeat(40), aliases: ['SDK', 'ｓｄｋ'], kb_ids: ['shared'] }], ids), null);
});

test('scope detection scans beyond the embedding cap and rejects excessive text instead of silently dropping the scope', () => {
  const result = plan('x'.repeat(1999) + '😁'.repeat(100) + '丙系统怎么查？');
  assert.equal(result.mode, 'single');
  assert.deepEqual(result.kb_ids, ['only-c']);
  assert.ok(result.parts[0]!.query.length <= 2000);
  assert.ok(result.parts[0]!.query.endsWith('丙系统怎么查？'));
  assert.ok(!/[\ud800-\udbff]$/.test(result.parts[0]!.query));
  const long = 'x'.repeat(998) + '😁'.repeat(1001) + '甲系统请求';
  assert.doesNotMatch(plan(long).parts[0]!.query, /\p{Cs}/u);
  assert.equal(planKnowledgeScope({ kb_ids: ids }, long).parts[0]!.query, long.slice(0, 2000));
  assert.equal(plan('x'.repeat(16_001)).mode, 'clarify');
  assert.equal(plan('ﬀ'.repeat(9000)).mode, 'clarify');
  assert.equal(planKnowledgeScope({ kb_ids: ids }, 'x'.repeat(16_001)).mode, 'all');
});

test('configuration schema describes the scope limits and required fields', () => {
  const defs = JSON.parse(readFileSync('schemas/config/common.schema.json', 'utf8')).$defs;
  assert.equal(defs.knowledgeConfig.properties.scopes.maxItems, 16);
  assert.deepEqual(defs.knowledgeScope.required, ['label', 'kb_ids']);
  assert.equal(defs.knowledgeScope.properties.kb_ids.minItems, 1);
  assert.equal(defs.knowledgeScope.properties.aliases.maxItems, 16);
  const guard = new RegExp(defs.knowledgeScopeName.pattern, 'u');
  assert.equal(guard.test('业务系统 A'), true);
  for (const name of ['x\ny', '   ', 'ｘ［１］', '【/知识参考】']) assert.equal(guard.test(name), false);
});
