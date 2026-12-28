import test from 'node:test';
import assert from 'node:assert/strict';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import type { Credential } from '../core/contracts/types';
import type { ConfigStoreContract } from '../infrastructure/config/configstore';
import { handleAdminInfraApiFor } from './admin-infra';

const original: Credential = {
  kind: 'rerank', name: 'ranker', enabled: true,
  base_url: 'https://gateway.example.com/v1', default_model: 'test-ranker', api_key: 'original-only',
};

function fixture(existing: Credential | null = original) {
  const writes: Credential[] = [];
  const configStore = {
    credentials: {
      get: async () => existing,
      upsert: async (value: Credential) => { writes.push(value); },
    },
  } as unknown as ConfigStoreContract;
  async function post(body: unknown, verify = false) {
    const req = Readable.from([Buffer.from(JSON.stringify(body))]) as unknown as IncomingMessage;
    let status = 0;
    let output = '';
    const res = {
      writeHead(code: number) { status = code; },
      end(raw: string) { output = raw; },
    } as unknown as ServerResponse;
    const path = '/admin/api/credentials' + (verify ? '/ranker/verify' : '');
    assert.equal(await handleAdminInfraApiFor({ configStore }, 'POST', path, req, res), true);
    assert.doesNotMatch(output, /original-only|new-only/);
    return { status, body: JSON.parse(output) };
  }
  return { writes, post };
}

test('编辑重排凭证只能在原用途、同一端点保留密钥', async () => {
  const { post, writes } = fixture();
  const edit = { ...original, api_key: '' };
  const changed = { ...edit, base_url: 'https://another.example.com/v1' };
  assert.equal((await post({ ...edit, kind: 'chat' })).status, 400);
  assert.equal((await post(changed)).status, 400);
  assert.equal((await post({ ...edit, base_url: original.base_url + '/other' })).status, 400);
  assert.equal((await fixture({ ...original, kind: 'both' }).post(edit)).status, 400);
  assert.equal((await fixture(null).post(edit)).status, 400);
  assert.equal(writes.length, 0);
  assert.equal((await post({ ...edit, base_url: original.base_url + '/', enabled: false })).status, 200);
  assert.equal(writes[0]?.api_key, original.api_key);
  assert.equal(writes[0]?.enabled, false);
  assert.equal((await post({ ...changed, api_key: 'new-only' })).status, 200);
  assert.equal(writes[1]?.api_key, 'new-only');
});

test('重排凭证验证默认用途与服务端绑定，忽略请求中的地址和密钥', async (t) => {
  const requests: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    requests.push(url);
    assert.equal(new Headers(init.headers).get('authorization'), 'Bearer original-only');
    return Response.json({ results: [{ index: 0, relevance_score: 1 }, { index: 1, relevance_score: 0 }] });
  });
  const { post } = fixture();
  const verified = await post({ base_url: 'https://another.example.com/v1', api_key: 'new-only' }, true);
  assert.equal(verified.body.ok, true);
  assert.equal(verified.body.capability, 'rerank');
  assert.equal((await post({ capability: 'chat' }, true)).body.ok, false);
  assert.equal((await post({ capability: 'reranker' }, true)).status, 400);
  assert.equal((await fixture({ ...original, enabled: false }).post({}, true)).body.ok, false);
  assert.equal((await fixture({ ...original, kind: 'embedding' }).post({ capability: 'rerank' }, true)).body.ok, false);
  assert.deepEqual(requests, ['https://gateway.example.com/v1/rerank']);
});
