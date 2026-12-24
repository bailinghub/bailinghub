import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { localObjectFile, localStorageBucket, objectKey, putObject, storageBucketForRuntime } from './object-storage';

test('local media storage: 写入 data/uploads 并返回公开 URL', async () => {
  const root = mkdtempSync(join(tmpdir(), 'bailing-local-upload-'));
  try {
    const bucket = localStorageBucket('https://hub.example.com');
    const key = objectKey(bucket, 'pub_demo', 'image/png');
    const url = await putObject(bucket, key, Buffer.from('png-bytes'), 'image/png', { root });
    assert.equal(url, `https://hub.example.com/uploads/${key}`);

    const target = localObjectFile(root, key);
    assert.ok(target);
    assert.equal(target.contentType, 'image/png');
    assert.equal(readFileSync(target.file, 'utf8'), 'png-bytes');
    assert.equal(localObjectFile(root, '../secret.txt'), null);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('local media storage: 显式 local 配置在运行期补齐公开 /uploads 地址', async () => {
  const bucket = storageBucketForRuntime({
    ...localStorageBucket(''),
    name: 'local-media',
    public_base_url: '',
    path_prefix: 'media',
  }, 'https://hub.example.com/');

  assert.equal(bucket.name, 'local-media');
  assert.equal(bucket.kind, 'local');
  assert.equal(bucket.public_base_url, 'https://hub.example.com/uploads');
  assert.equal(bucket.path_prefix, 'media');
});

test('cloud uploads: documents are attachments, only matching image and audio keys retain media types', async (t) => {
  const stored: Headers[] = [];
  t.mock.method(globalThis, 'fetch', async (_input: unknown, init: RequestInit) => {
    assert.equal(init.method, 'PUT');
    assert.equal(init.redirect, 'error');
    stored.push(new Headers(init.headers));
    return new Response(null, { status: 200 });
  });
  for (const kind of ['cos', 'oss'] as const) {
    const bucket = { ...localStorageBucket(''), kind, bucket: 'media', region: 'test',
      endpoint: 'https://storage.example.com', public_base_url: 'https://cdn.example.com' };
    for (const [key, mime, inline] of [
      ['item.html', 'text/html', false], ['item.xml', 'application/xml', false],
      ['item.xml', 'text/xml', false], ['item.svg', 'image/svg+xml', false],
      ['item.html', 'image/png', false], ['item.png', 'text/html', false],
      ['item.bin', 'application/octet-stream', false],
      ['item.png', 'image/png', true], ['item.jpg', 'image/jpeg', true],
      ['item.webm', 'audio/webm', true],
    ] as const) {
      const url = await putObject(bucket, key, Buffer.from('fixture'), mime);
      assert.equal(url, 'https://cdn.example.com/' + key);
      const headers = stored.shift()!;
      assert.ok(headers.has('authorization'));
      assert.equal(headers.get('content-type'), inline ? mime : 'application/octet-stream');
      assert.equal(headers.get('content-disposition'), inline ? null : 'attachment');
      assert.equal(headers.get('cache-control'), inline ? null : 'no-store');
    }
  }
});
