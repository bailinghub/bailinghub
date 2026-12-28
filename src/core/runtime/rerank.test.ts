import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { rerankEndpoint, RerankRequestError, rerankViaApi } from './rerank';

const cred = { base_url: 'https://models.example.com/v1', api_key: 'sample-key' };
const docs = ['条文甲', '条文乙'];
const results = [{ index: 1, relevance_score: 0.92, document: { text: 'untrusted' } }, { index: 0, relevance_score: 0 }];
const nativePath = '/api/v1/services/rerank/text-rerank/text-rerank';
const invalid = { name: 'RerankRequestError', kind: 'invalid_response' };

test('重排端点只在百炼标准前缀下自动切换同源路径，完整地址保持协议', () => {
  for (const [base, target] of [
    ['https://dashscope.aliyuncs.com/compatible-mode/v1/', 'https://dashscope.aliyuncs.com' + nativePath],
    ['https://dashscope-intl.aliyuncs.com/api/v1', 'https://dashscope-intl.aliyuncs.com' + nativePath],
    ['https://ws1.cn-beijing.maas.aliyuncs.com/compatible-api/v1', 'https://ws1.cn-beijing.maas.aliyuncs.com' + nativePath],
    ['https://private.example.com/proxy' + nativePath, 'https://private.example.com/proxy' + nativePath],
    ['https://dashscope.aliyuncs.com.example.org/v1', 'https://dashscope.aliyuncs.com.example.org/v1/rerank'],
    ['https://dashscope.aliyuncs.com/compatible-api/v1/reranks', 'https://dashscope.aliyuncs.com/compatible-api/v1/reranks'],
    ['https://service.example.com/rerank/', 'https://service.example.com/rerank'],
    ['http://[::1]:8088/v1/', 'http://[::1]:8088/v1/rerank'],
  ] as const) {
    const parsed = rerankEndpoint(base);
    assert.equal(parsed?.url, target);
    assert.equal(parsed?.native, target.endsWith(nativePath));
  }
  for (const url of ['https://user:pass@service.example.com', 'https://name.example.com/?token=1', 'https://name.example.com/#a',
    'http://127.0.0.1', 'http://127.0.0.1:0', 'http://localhost:80', 'http://example.com', 'file:///tmp/a', 'https:bad-address']) {
    assert.equal(rerankEndpoint(url), null, url);
  }
});

test('标准重排按原始编号重组打分，包括 0 分，丢弃服务返回的文档', async () => {
  const got = await rerankViaApi(cred, 'ranker', '乙', docs, { fetchImpl: async (url, init) => {
    assert.equal(url, 'https://models.example.com/v1/rerank');
    assert.equal(init?.method, 'POST');
    assert.equal(init?.redirect, 'error');
    assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer sample-key');
    assert.deepEqual(JSON.parse(String(init?.body)), { model: 'ranker', query: '乙', documents: docs, top_n: 2 });
    return Response.json({ results, meta: { tokens: { input_tokens: 12 } } });
  } });
  assert.deepEqual(got, { scores: [0, 0.92], tokens: 12 });
});

test('百炼重排仅发送嵌套请求，不要求服务回传正文，按回执读取总用量', async () => {
  const got = await rerankViaApi({ ...cred, base_url: 'https://dashscope.aliyuncs.com/compatible-mode/v1' },
    'qwen3-rerank', '乙', docs, { fetchImpl: async (url, init) => {
      assert.equal(url, 'https://dashscope.aliyuncs.com' + nativePath);
      assert.deepEqual(JSON.parse(String(init?.body)), {
        model: 'qwen3-rerank', input: { query: '乙', documents: docs }, parameters: { top_n: 2 },
      });
      return Response.json({ output: { results }, usage: { prompt_tokens: 16, total_tokens: 18 } });
    } });
  assert.deepEqual(got, { scores: [0, 0.92], tokens: 18 });
});

test('缺少用量或用量为非法计数时保留有效排序，不编造消耗', async () => {
  for (const usage of [undefined, { total_tokens: -1 }, { total_tokens: '123' }]) {
    const got = await rerankViaApi(cred, 'ranker', '乙', docs, { fetchImpl: async () => Response.json({ results, usage }) });
    assert.deepEqual(got, { scores: [0, 0.92] });
  }
});

test('重排拒绝重复、超界、漏项、非数值、响应损坏及超限', async () => {
  const fixtures = [
    Response.json({ results: [results[0]] }), Response.json({ results: [results[1], results[1]] }),
    Response.json({ results: [...results, { index: 2, relevance_score: 0.8 }] }),
    ...[-1, 2, 0.5, '1'].map(index => Response.json({ results: [results[1], { index, relevance_score: 0.9 }] })),
    ...['1', null, true].map(score => Response.json({ results: [results[1], { index: 1, relevance_score: score }] })),
    new Response('{"results":[{"index":0,"relevance_score":1e400},{"index":1,"relevance_score":1}]}'),
    Response.json({ error: 'sample-key', results }), new Response('not json'), new Response(null),
    new Response(' '.repeat(128 * 1024 + 1) + JSON.stringify({ results })),
    new Response(JSON.stringify({ results }), { headers: { 'content-length': String(128 * 1024 + 1) } }),
  ];
  for (const response of fixtures) {
    await assert.rejects(rerankViaApi(cred, 'ranker', '乙', docs, { fetchImpl: async () => response }), invalid);
  }
});

test('重排校验调用边界，拒绝其他用途、停用凭证、超量候选和已取消的请求', async () => {
  let calls = 0;
  const fetchImpl = async () => { calls++; return Response.json({ results }); };
  for (const extra of [{ kind: 'chat' }, { kind: 'embedding' }, { kind: 'both' }, { enabled: false }, { api_key: '' }] as const) {
    await assert.rejects(rerankViaApi({ ...cred, ...extra }, 'ranker', '乙', docs, { fetchImpl }), { kind: 'failed' });
  }
  for (const batch of [[], [''], Array<string>(21).fill('资料'), ['x'.repeat(2049)]]) {
    await assert.rejects(rerankViaApi(cred, 'ranker', '乙', batch, { fetchImpl }), { kind: 'failed' });
  }
  await assert.rejects(rerankViaApi(cred, 'ranker', 'x'.repeat(4001), docs, { fetchImpl }), { kind: 'failed' });
  await assert.rejects(rerankViaApi(cred, 'ranker', '乙', docs, { fetchImpl, signal: AbortSignal.abort() }), { kind: 'timeout' });
  assert.equal(calls, 0);
});

test('重排请求超时会中止等待响应与读取正文，错误消息不含密钥、资料或 URL', async () => {
  const hanging: typeof fetch = (_url, init) => new Promise<Response>((_, reject) => {
    init?.signal?.addEventListener('abort', () => reject(new Error('sensitive input')));
  });
  await assert.rejects(rerankViaApi(cred, 'ranker', '乙', docs, { timeoutMs: 20, fetchImpl: hanging }), { kind: 'timeout' });
  let cancelled = false;
  await assert.rejects(rerankViaApi(cred, 'ranker', '乙', docs, { timeoutMs: 20, fetchImpl: async () =>
    new Response(new ReadableStream({ cancel() { cancelled = true; } })) }), { kind: 'timeout' });
  assert.equal(cancelled, true);
  for (const fetchImpl of [
    async () => new Response('sensitive input', { status: 429 }),
    async () => { throw new Error('sensitive input'); },
  ]) {
    await assert.rejects(rerankViaApi(cred, 'ranker', '乙', docs, { fetchImpl }), (e: unknown) => {
      assert.ok(e instanceof RerankRequestError);
      assert.equal(e.kind, 'failed');
      assert.doesNotMatch(String(e) + JSON.stringify(e), /sensitive|条文|example\.com|sample-key/);
      return true;
    });
  }
});

test('本机 HTTP 接受 20 段批量重排，拒绝跟随重定向转交文档', async (t) => {
  const paths: string[] = [];
  const server = createServer(async (req, res) => {
    paths.push(req.url!);
    let raw = '';
    req.setEncoding('utf8');
    for await (const part of req) raw += part;
    if (req.url === '/redirect/rerank') res.writeHead(307, { location: '/target' });
    const items = JSON.parse(raw).documents as string[];
    res.end(JSON.stringify({ results: items.map((_, index) => ({ index, relevance_score: index / 20 })).reverse() }));
  });
  t.after(() => { server.close(); server.closeAllConnections(); });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  const local = { ...cred, base_url: `http://127.0.0.1:${addr.port}/v1` };
  const batch = Array.from({ length: 20 }, (_, i) => '合成片段' + i);
  assert.deepEqual(await rerankViaApi(local, 'ranker', '乙', batch), { scores: batch.map((_, index) => index / 20) });
  await assert.rejects(rerankViaApi({ ...local, base_url: local.base_url.replace('/v1', '/redirect') }, 'ranker', '乙', docs), { kind: 'failed' });
  assert.deepEqual(paths, ['/v1/rerank', '/redirect/rerank']);
});
