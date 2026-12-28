// 重排只使用已配置的模型凭证。候选正文和上游响应均不进入错误消息。
import type { Credential } from '../contracts/types';

export type RerankRequestErrorKind = 'timeout' | 'invalid_response' | 'failed';

export class RerankRequestError extends Error {
  override readonly name = 'RerankRequestError';

  constructor(public readonly kind: RerankRequestErrorKind, public readonly status?: number) {
    super(status === undefined ? `rerank: ${kind}` : `rerank: ${kind} (HTTP ${status})`);
  }
}

const NATIVE_PATH = '/api/v1/services/rerank/text-rerank/text-rerank';
const MAX_RESPONSE_BYTES = 128 * 1024;
const MAX_DOCS = 20;

type RerankCredential = Pick<Credential, 'base_url' | 'api_key'> & Partial<Pick<Credential, 'kind' | 'enabled'>>;
interface RerankOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}

/** 地址只来自凭证。识别百炼官方前缀时只替换同源路径，网关也可以显式配置完整端点。 */
export function rerankEndpoint(baseUrl: string): { url: string; path: string; native: boolean } | null {
  if (typeof baseUrl !== 'string' || baseUrl.length > 255 || /[\\?#\s\p{Cc}]/u.test(baseUrl)
    || !/^https?:\/\/[^/@]+(?:\/|$)/i.test(baseUrl)) return null;
  let url: URL;
  try { url = new URL(baseUrl); } catch { return null; }
  const loopback = /^http:\/\/(?:127\.0\.0\.1|\[::1\]):([0-9]{1,5})(?:\/|$)/i.exec(baseUrl);
  if ((url.protocol !== 'https:' && !(loopback && Number(loopback[1]) > 0)) || url.username || url.password) return null;
  const prefix = url.pathname.replace(/\/+$/, '');
  const dashscope = /^dashscope(?:-intl|-us)?\.aliyuncs\.com$/.test(url.hostname)
    || /^[a-z0-9-]+\.[a-z0-9-]+\.maas\.aliyuncs\.com$/.test(url.hostname);
  if (dashscope && ['', '/v1', '/compatible-mode/v1', '/compatible-api/v1', '/api/v1'].includes(prefix)) {
    url.pathname = NATIVE_PATH;
  } else {
    url.pathname = prefix.endsWith(NATIVE_PATH) || /\/reranks?$/.test(prefix) ? prefix : `${prefix}/rerank`;
  }
  const native = url.pathname.endsWith(NATIVE_PATH);
  const path = native ? NATIVE_PATH : url.pathname.endsWith('/reranks') ? '/reranks' : '/rerank';
  return { url: url.href, path, native };
}

function invalid(): never { throw new RerankRequestError('invalid_response'); }

async function readPayload(response: Response, signal: AbortSignal): Promise<unknown> {
  if (!response.body) invalid();
  if (Number(response.headers.get('content-length')) > MAX_RESPONSE_BYTES) {
    void response.body.cancel().catch(() => {});
    invalid();
  }
  const reader = response.body.getReader();
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener('abort', cancel, { once: true });
  try {
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    while (true) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_RESPONSE_BYTES) { cancel(); invalid(); }
      chunks.push(value);
    }
    signal.throwIfAborted();
    const raw = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, bytes));
    return JSON.parse(raw);
  } catch {
    invalid();
  } finally {
    signal.removeEventListener('abort', cancel);
    reader.releaseLock();
  }
}

function parseScores(input: unknown, native: boolean, expected: number): { scores: number[]; tokens?: number } {
  const data = input as {
    results?: unknown; output?: { results?: unknown }; error?: unknown;
    usage?: { total_tokens?: unknown; input_tokens?: unknown; prompt_tokens?: unknown };
    meta?: { tokens?: { input_tokens?: unknown } };
  } | null;
  const results = native ? data?.output?.results : data?.results;
  if (!data || data.error || !Array.isArray(results) || results.length !== expected) invalid();
  const scores = new Array<number>(expected);
  for (const item of results) {
    const index = item?.index;
    const score = item?.relevance_score;
    if (!Number.isInteger(index) || index < 0 || index >= expected || scores[index] !== undefined || !Number.isFinite(score)) invalid();
    scores[index] = score;
  }
  const tokens = data.usage?.total_tokens ?? data.usage?.input_tokens ?? data.usage?.prompt_tokens ?? data.meta?.tokens?.input_tokens;
  return typeof tokens === 'number' && Number.isSafeInteger(tokens) && tokens >= 0 ? { scores, tokens } : { scores };
}

/** 只改顺序，调用者始终使用本地候选原文。返回的 scores 与输入顺序一一对应。 */
export async function rerankViaApi(
  cred: RerankCredential, model: string, query: string, documents: string[], options: RerankOptions = {},
): Promise<{ scores: number[]; tokens?: number }> {
  const endpoint = rerankEndpoint(cred.base_url);
  if (!endpoint || (cred.kind !== undefined && cred.kind !== 'rerank') || cred.enabled === false
    || typeof cred.api_key !== 'string' || !cred.api_key.trim() || /\p{Cc}/u.test(cred.api_key)
    || typeof model !== 'string' || !/^[^\s\p{Cc}]{1,128}$/u.test(model)
    || typeof query !== 'string' || !query.trim() || query.length > 4000
    || !Array.isArray(documents) || !documents.length || documents.length > MAX_DOCS) throw new RerankRequestError('failed');
  for (const doc of documents) {
    if (typeof doc !== 'string' || !doc.trim() || doc.length > 2048) throw new RerankRequestError('failed');
  }
  const body = endpoint.native
    ? { model, input: { query, documents }, parameters: { top_n: documents.length } }
    : { model, query, documents, top_n: documents.length };
  const timeoutMs = Number.isFinite(options.timeoutMs) ? Math.max(1, Math.min(options.timeoutMs!, 30_000)) : 5000;
  const deadline = new AbortController();
  const signal = options.signal ? AbortSignal.any([options.signal, deadline.signal]) : deadline.signal;
  const timer = setTimeout(() => deadline.abort(), timeoutMs);
  try {
    signal.throwIfAborted();
    const response = await (options.fetchImpl ?? fetch)(endpoint.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${cred.api_key}` },
      body: JSON.stringify(body),
      redirect: 'error',
      signal,
    });
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      throw new RerankRequestError('failed', response.status);
    }
    return parseScores(await readPayload(response, signal), endpoint.native, documents.length);
  } catch (error) {
    if (signal.aborted) throw new RerankRequestError('timeout');
    if (error instanceof RerankRequestError) throw error;
    throw new RerankRequestError('failed');
  } finally {
    clearTimeout(timer);
  }
}
