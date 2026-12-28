import { test } from 'node:test';
import assert from 'node:assert/strict';
import { verifyCredentialConnection } from './credential-verify';

const credential = {
  base_url: 'https://llm.example.com/v1',
  api_key: 'sk-test',
  default_model: 'model-a',
};

function mockFetch(handler: (url: string, init: RequestInit) => Response): typeof fetch {
  return (async (url: string | URL | Request, init?: RequestInit) => handler(String(url), init ?? {})) as typeof fetch;
}

test('verifyCredentialConnection: chat 走 chat/completions 并返回可达', async () => {
  const got = await verifyCredentialConnection({ credential, capability: 'chat' }, mockFetch((url, init) => {
    assert.equal(url, 'https://llm.example.com/v1/chat/completions');
    assert.equal((init.headers as Record<string, string>).authorization, 'Bearer sk-test');
    const body = JSON.parse(String(init.body));
    assert.equal(body.model, 'model-a');
    assert.equal(body.messages[0].content, 'Reply with exactly OK.');
    return new Response(JSON.stringify({ choices: [{ message: { content: 'OK' } }] }), { status: 200 });
  }));

  assert.equal(got.ok, true);
  assert.equal(got.capability, 'chat');
  assert.equal(got.model, 'model-a');
  assert.equal(got.endpoint, '/chat/completions');
  assert.match(got.message, /OK/);
});

test('verifyCredentialConnection: vision 发送 image_url 多模态请求', async () => {
  const got = await verifyCredentialConnection({ credential, capability: 'vision', model: 'vl-model' }, mockFetch((_url, init) => {
    const body = JSON.parse(String(init.body));
    assert.equal(body.model, 'vl-model');
    assert.equal(body.messages[0].content[1].type, 'image_url');
    assert.match(body.messages[0].content[1].image_url.url, /^data:image\/png;base64,/);
    return new Response(JSON.stringify({ choices: [{ message: { content: 'OK.' } }] }), { status: 200 });
  }));

  assert.equal(got.ok, true);
  assert.equal(got.capability, 'vision');
});

test('verifyCredentialConnection: embedding 走 embeddings 并报告维度', async () => {
  const got = await verifyCredentialConnection({ credential, capability: 'embedding', model: 'embed-model' }, mockFetch((url, init) => {
    assert.equal(url, 'https://llm.example.com/v1/embeddings');
    const body = JSON.parse(String(init.body));
    assert.equal(body.model, 'embed-model');
    assert.equal(body.input, 'bailing credential health check');
    return new Response(JSON.stringify({ data: [{ embedding: [0.1, 0.2, 0.3] }] }), { status: 200 });
  }));

  assert.equal(got.ok, true);
  assert.equal(got.message, '向量接口可达，维度 3');
});

test('verifyCredentialConnection: HTTP 错误提取平台 error code/message', async () => {
  const got = await verifyCredentialConnection({ credential, capability: 'vision', model: 'bad-vl' }, mockFetch(() => new Response(JSON.stringify({
    error: { code: 'access_denied', message: 'Access denied' },
  }), { status: 403 })));

  assert.equal(got.ok, false);
  assert.equal(got.status, 403);
  assert.equal(got.message, 'HTTP 403: access_denied: Access denied');
});

test('verifyCredentialConnection: 含空白的模型名失败时提示检查 API 模型 ID', async () => {
  const got = await verifyCredentialConnection({ credential, capability: 'chat', model: 'Kimi K3' }, mockFetch(() => new Response(JSON.stringify({
    error: { message: 'model not found' },
  }), { status: 404 })));

  assert.equal(got.ok, false);
  assert.match(got.message, /模型 ID 含空白字符/);
  assert.match(got.message, /\/models/);
});

test('verifyCredentialConnection: 专用重排凭证用合成片段验证索引与分数，不回显上游错误', async () => {
  const check = { credential: { ...credential, kind: 'rerank' }, capability: 'rerank' } as const;
  const ok = await verifyCredentialConnection(check, mockFetch((url, init) => {
    assert.equal(url, 'https://llm.example.com/v1/rerank');
    const body = JSON.parse(String(init.body));
    assert.equal(body.documents.length, 2);
    assert.equal(body.model, credential.default_model);
    return Response.json({ results: [{ index: 1, relevance_score: 0.1 }, { index: 0, relevance_score: 0.9 }], usage: { total_tokens: 36 } });
  }));
  assert.equal(ok.ok, true);
  assert.equal(ok.endpoint, '/rerank');
  assert.match(ok.message, /36 Token/);
  const fail = await verifyCredentialConnection(check, mockFetch(() => new Response('confidential', { status: 401 })));
  assert.equal(fail.ok, false);
  assert.equal(fail.status, 401);
  assert.doesNotMatch(JSON.stringify(fail), /confidential|llm.example.com|sk-test/);
  const noResults = await verifyCredentialConnection(check, mockFetch(() => Response.json({ results: [] })));
  assert.equal(noResults.ok, false);
  assert.match(noResults.message, /重排响应无效/);
});

test('verifyCredentialConnection: 重排与其他凭证相互隔离，拒绝时零请求', async () => {
  let count = 0;
  const f = mockFetch(() => { count++; return Response.json({}); });
  for (const kind of ['embedding', 'both', 'chat', undefined] as const) {
    assert.equal((await verifyCredentialConnection({ credential: { ...credential, kind }, capability: 'rerank' }, f)).ok, false);
  }
  for (const capability of ['vision', 'chat', 'embedding'] as const) {
    assert.equal((await verifyCredentialConnection({ credential: { ...credential, kind: 'rerank' }, capability }, f)).ok, false);
  }
  const disabled = { ...credential, kind: 'rerank', enabled: false } as const;
  assert.equal((await verifyCredentialConnection({ credential: disabled, capability: 'rerank' }, f)).ok, false);
  assert.equal(count, 0);
});
