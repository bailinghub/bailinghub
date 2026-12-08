import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { ClientRepository } from '../infrastructure/config/config-client-repository';
import { RouteRepository } from '../infrastructure/config/config-route-repository';
import { MysqlStore } from '../infrastructure/state/state-mysql';
import { ChatConfigRepository } from '../infrastructure/config/config-chat-repository';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { createPool } from 'mysql2/promise';
import type { AppConfig } from '../core/config/config';
import { migrateBailingHubCoreSchema } from '../infrastructure/schema/core-schema-migrator';
import { UsageRepository } from '../modules/usage/repository';
import { getUsageIdentity } from '../modules/usage/identity';
import { BillingRepository, getBillingRepository } from '../modules/usage/billing-repository';
import { setBillingPolicy } from '../modules/usage/billing-policy-admin';
import { ReferencePricing } from '../modules/usage/pricing';
import type { BillingRequest } from '../modules/usage/billing-contracts';
import { createBailingHubKernel } from './kernel';

const enabled = process.env.BAILING_USAGE_TEST_MYSQL === '1';
function gate() {
  let release!: () => void;
  const promise = new Promise<void>(resolve => { release = resolve; });
  return { promise, release };
}
async function until(predicate: () => boolean, message: string) {
  for (let i = 0; i < 300; i++) { if (predicate()) return; await delay(10); }
  throw new Error(message);
}

/** Fresh loopback schema and synthetic provider; never loads deployment configuration. */
async function fixture(schedulerMode: 'managed' | 'standalone' = 'managed') {
  const database = `kernel_usage_${randomUUID().replaceAll('-', '')}`;
  const dir = mkdtempSync(join(tmpdir(), 'bailinghub-usage-lifecycle-'));
  const mysql = { host: '127.0.0.1', port: Number(process.env.BAILING_USAGE_TEST_MYSQL_PORT ?? 16307), user: 'root', password: '', connectionLimit: 8 };
  const admin = createPool(mysql);
  const providerGate = gate();
  const cleanup: Array<() => void | Promise<unknown>> = [() => rmSync(dir, { recursive: true, force: true }), () => admin.end()];
  async function dispose() {
    providerGate.release();
    let failed = false;
    for (const release of cleanup.reverse()) { try { await release(); } catch { failed = true; } }
    if (failed) throw new Error('Synthetic Kernel fixture cleanup failed');
  }
  try {
  await admin.query(`CREATE DATABASE \`${database}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_bin`);
  cleanup.push(() => admin.query(`DROP DATABASE \`${database}\``));
  await migrateBailingHubCoreSchema({ mysql: { ...mysql, database }, logger: { log() {}, warn() {} } });
  const pool = createPool({ ...mysql, database });
  cleanup.push(() => pool.end());
  const repository = new UsageRepository(() => pool);
  const state = { calls: 0 };
  const provider = createServer(async (req, res) => {
    for await (const _chunk of req) { /* synthetic input only */ }
    const executionId = `synthetic-original-${++state.calls}`;
    await providerGate.promise;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(req.url === '/v1/chat/completions'
      ? { id: executionId, choices: [{ index: 0, message: { role: 'assistant', content: 'Synthetic output' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }
      : { id: executionId, data: [{ url: 'https://synthetic.invalid/image.png' }], usage: { input_image_count: 0, output_image_count: 1, output_image_type: '1k', output_width: 1024, output_height: 1024 } }));
  });
  cleanup.push(() => { provider.close(); provider.closeAllConnections(); });
  await new Promise<void>(resolve => provider.listen(0, '127.0.0.1', resolve));
  const modelId = 'synthetic/image', endpointId = 'synthetic-provider';
  const price = { source: 'openrouter', modelId, endpointId, currency: 'USD', fetchedAt: Date.now(),
    lines: [{ billable: 'output_image', unit: 'image', costUsd: '0.2', variant: '1k' }] };
  await pool.query('INSERT INTO bz_usage_price_snapshots VALUES(?,?,?)', [
    createHash('sha256').update(`image:${modelId}`).digest('hex'), JSON.stringify({ fetchedAt: Date.now(), items: [{ id: endpointId, pricing: price }] }), Date.now(),
  ]);
  const service = await repository.putService({ id: 'synthetic-image', label: 'Synthetic image', expectedRevision: 0, config: {
    credential: 'synthetic', model: 'synthetic-image', providerScope: database, maxInputBytes: 16384, maxOutputTokens: 100, timeoutMs: 10000,
    purpose: 'tool', pricing: { source: 'openrouter', kind: 'image', modelId, endpointId },
    tool: { name: 'generate_image', capability: 'image_generation', description: 'Synthetic image', outputs: ['image'], adapter: 'aliyun-image',
      parameters: [{ name: 'prompt', type: 'string', required: true, description: 'Synthetic input' }] },
  } });
  const identity = getUsageIdentity(repository);
  const chatModelId = 'synthetic/chat';
  const chat = await repository.putService({ id: 'synthetic-chat', label: 'Synthetic chat', expectedRevision: 0, config: {
    ...service.config, purpose: 'chat', tool: undefined, pricing: { source: 'openrouter', kind: 'chat', modelId: chatModelId, endpointId },
  } });
  await pool.query('INSERT INTO bz_usage_price_snapshots VALUES(?,?,?)', [createHash('sha256').update(`chat:${chatModelId}`).digest('hex'),
    JSON.stringify({ fetchedAt: Date.now(), items: [{ id: endpointId, pricing: { source: 'openrouter', modelId: chatModelId, endpointId, currency: 'USD', fetchedAt: Date.now(),
      lines: [{ billable: 'prompt', unit: 'token', costUsd: '0.01' }, { billable: 'completion', unit: 'token', costUsd: '0.01' }] } }] }), Date.now()]);
  const issuer = await identity.createIssuer({ id: 'synthetic-product', label: 'Synthetic product', permissions: ['identity:exchange'], service_ids: [service.id, chat.id] });
  const user = await identity.exchange(issuer.credential!, { request_key: randomUUID(), tenant: 'synthetic', subject: 'same-subject', service_id: service.id, model_access: 'token_gateway' });
  const tokens = getBillingRepository(repository);
  await tokens.putPlan({ id: 'synthetic-plan', label: 'Synthetic allowance', expected_revision: 0, config: {
    mode: 'credits', serviceIds: [service.id, chat.id], priceUsd: 100, multiplier: 1, duration: { unit: 'month', count: 1 },
  } });
  await tokens.grant(user.session.accountId, { request_key: 'synthetic-grant', plan_id: 'synthetic-plan', expected_revision: 0 });
  const config: AppConfig = {
    root: process.cwd(), runtimeRoot: dir, env: 'development', server: { host: '127.0.0.1', port: 0, token: '' }, brand: { name: 'Synthetic lifecycle test' },
    displayTz: 'Asia/Shanghai', displayTzLabel: '北京时间', auditRetentionDays: 0, alerts: null, metrics: { enabled: false, token: '', scrapeTimeoutMs: 1000 },
    bootstrapAdmin: null, concurrency: 1, killSwitchFile: join(dir, '.paused'), claudeBin: 'synthetic-unused', defaultProfile: 'readonly', brainDir: join(dir, 'brain'),
    state: { backend: 'mysql', jsonlPath: join(dir, 'jobs.jsonl'), mysql: { ...mysql, database } }, projects: {},
    llmCredentials: { synthetic: { base_url: `http://127.0.0.1:${(provider.address() as AddressInfo).port}/v1`, api_key: 'REPLACE_ME' } },
    executor: { hubUrl: '', token: '', executorId: 'synthetic', targets: [], waitMs: 100, concurrency: 1, labels: [] },
  };
  const warnings: string[] = [];
  const kernel = createBailingHubKernel({ instanceKey: database, config, schedulerMode, bootstrapLocalAdmin: false,
    logger: { log() {}, warn(message) { warnings.push(message); }, error() {} } });
  cleanup.push(() => kernel.close(5000));
  await kernel.initialize();
  const server = createServer((req, res) => { void kernel.handle(req, res).catch(error => res.destroy(error)); });
  cleanup.push(() => { server.close(); server.closeAllConnections(); });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  async function api(path: string, method = 'GET', body?: unknown) {
    const response = await fetch(base + path, { method, headers: { authorization: `Bearer ${user.credential}`, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, body: await response.json() as Record<string, any> };
  }
  const request = (operationId: string) => api('/usage/v1/model/tools/requests', 'POST', { operation_id: operationId, service_id: service.id, arguments: { prompt: 'Synthetic input' } });
  const chatRequest = (operationId: string) => api('/usage/v1/model/requests', 'POST', { operation_id: operationId, service_id: chat.id, messages: [{ role: 'user', content: 'Synthetic input' }] });
  return { kernel, repository, pool, base, user, providerGate, state, request, chatRequest, api, warnings, close: dispose };
  } catch (error) { await dispose().catch(() => {}); throw error; }
}

test('Kernel drains detached model completion and late SQL settlement; timeout retains pool for same-instance retry', { skip: !enabled }, async () => {
  const h = await fixture(), operationId = randomUUID(), settlementGate = gate();
  const prototype = BillingRepository.prototype as unknown as { settleRecorded(r: BillingRequest): Promise<BillingRequest> };
  const original = prototype.settleRecorded;
  let entered = false, kernelRepository: UsageRepository | undefined;
  prototype.settleRecorded = async function (this: BillingRepository, r) {
    if (r.operationId === operationId) { entered = true; kernelRepository = this.repository; await settlementGate.promise; }
    return original.call(this, r);
  };
  try {
    const first = await h.request(operationId);
    assert.equal(first.status, 202); assert.equal(first.body.result_state, 'pending');
    await until(() => h.state.calls === 1, 'Synthetic provider did not start');
    await assert.rejects(h.kernel.close(10), /usage background drain timed out/);
    assert.equal((await h.request(operationId)).status, 503);
    h.providerGate.release();
    await until(() => entered, 'Late settlement did not start');
    await assert.rejects(h.kernel.close(0), /usage background drain timed out/);
    assert.ok(kernelRepository); await kernelRepository.getPool().query('SELECT 1');
    const [before] = await h.pool.query<any[]>('SELECT result_state,billing_state FROM bz_usage_billing_requests');
    assert.equal(before[0].result_state, 'complete'); assert.equal(before[0].billing_state, 'pending');
    settlementGate.release();
    await h.kernel.close(2000);
    const [after] = await h.pool.query<any[]>('SELECT result_state,billing_state FROM bz_usage_billing_requests');
    assert.equal(after[0].result_state, 'complete'); assert.equal(after[0].billing_state, 'settled');
    const [ledger] = await h.pool.query<any[]>('SELECT COUNT(*) n FROM bz_usage_billing_ledger');
    assert.equal(Number(ledger[0].n), 1); assert.equal(h.state.calls, 1);
  } finally { settlementGate.release(); prototype.settleRecorded = original; await h.close(); }
});

test('normal model HTTP delivery does not wait for SQL settlement, but Kernel close does', { skip: !enabled }, async () => {
  const h = await fixture(), operationId = randomUUID(), settlementGate = gate();
  const prototype = BillingRepository.prototype as unknown as { settleRecorded(r: BillingRequest): Promise<BillingRequest> };
  const original = prototype.settleRecorded;
  let entered = false;
  prototype.settleRecorded = async function (this: BillingRepository, r) {
    if (r.operationId === operationId) { entered = true; await settlementGate.promise; }
    return original.call(this, r);
  };
  try {
    h.providerGate.release();
    const response = await h.chatRequest(operationId);
    assert.equal(response.status, 200); assert.equal(response.body.result_state, 'complete'); assert.equal(response.body.billing_state, 'pending');
    await until(() => entered, 'Normal model settlement did not start');
    await assert.rejects(h.kernel.close(10), /usage background drain timed out/);
    settlementGate.release(); await h.kernel.close(2000);
    const [rows] = await h.pool.query<any[]>('SELECT billing_state FROM bz_usage_billing_requests');
    assert.equal(rows[0].billing_state, 'settled'); assert.equal(h.state.calls, 1);
  } finally { settlementGate.release(); prototype.settleRecorded = original; await h.close(); }
});

test('failed background settlement retains original result and durable pending without replaying the provider', { skip: !enabled }, async () => {
  const h = await fixture(), operationId = randomUUID();
  const prototype = BillingRepository.prototype as unknown as { settleRecorded(r: BillingRequest): Promise<BillingRequest> };
  const original = prototype.settleRecorded;
  let fail = true;
  prototype.settleRecorded = async function (this: BillingRepository, r) {
    if (r.operationId === operationId && fail) throw new Error('SYNTHETIC_PRIVATE_ERROR_MUST_NOT_BE_LOGGED');
    return original.call(this, r);
  };
  try {
    assert.equal((await h.request(operationId)).status, 202); h.providerGate.release();
    await until(() => h.warnings.some(x => x.includes('usage background settlement failed')), 'Settlement failure was not observed');
    const recovered = await h.request(operationId);
    assert.equal(recovered.status, 200); assert.equal(recovered.body.result_state, 'complete'); assert.equal(recovered.body.billing_state, 'pending');
    assert.equal(h.warnings.join('\n').includes('SYNTHETIC_PRIVATE_ERROR'), false);
    await h.kernel.close(2000); // pending is persisted work for maintenance, not an active provider or retry permit
    const [before] = await h.pool.query<any[]>('SELECT result_hash,billing_state FROM bz_usage_billing_requests');
    assert.ok(before[0].result_hash); assert.equal(before[0].billing_state, 'pending');
    fail = false;
    await getBillingRepository(h.repository).reconcilePendingUsage();
    const [after] = await h.pool.query<any[]>('SELECT billing_state FROM bz_usage_billing_requests');
    const [ledger] = await h.pool.query<any[]>('SELECT COUNT(*) n FROM bz_usage_billing_ledger');
    assert.equal(after[0].billing_state, 'settled'); assert.equal(Number(ledger[0].n), 1); assert.equal(h.state.calls, 1);
  } finally { prototype.settleRecorded = original; await h.close(); }
});

test('standalone shutdown uses the same Kernel background barrier before exit', { skip: !enabled }, async () => {
  const h = await fixture('standalone');
  let exitCode: number | undefined;
  let standalone: ReturnType<typeof h.kernel.createStandaloneServer> | undefined;
  try {
    standalone = h.kernel.createStandaloneServer({ exit(code) { exitCode = code; } });
    await standalone.start();
    assert.equal((await h.request(randomUUID())).status, 202);
    await until(() => h.state.calls === 1, 'Synthetic provider did not start');
    let finished = false;
    const closing = standalone.shutdown('test').then(() => { finished = true; });
    await delay(20);
    assert.equal(finished, false); assert.equal(exitCode, undefined);
    h.providerGate.release(); await closing;
    assert.equal(exitCode, 0);
    const [rows] = await h.pool.query<any[]>('SELECT billing_state FROM bz_usage_billing_requests');
    assert.equal(rows[0].billing_state, 'settled'); assert.equal(h.state.calls, 1);
  } finally { h.providerGate.release(); await standalone?.shutdown('test'); await h.close(); }
});

test('Kernel waits for a real locked completion transaction before pool close', { skip: !enabled }, async () => {
  const h = await fixture(), operationId = randomUUID();
  const lock = await h.pool.getConnection();
  try {
    assert.equal((await h.request(operationId)).status, 202);
    await until(() => h.state.calls === 1, 'Synthetic provider did not start');
    await lock.beginTransaction();
    await lock.query('SELECT id FROM bz_usage_billing_requests WHERE operation_id=? FOR UPDATE', [operationId]);
    h.providerGate.release();
    await assert.rejects(h.kernel.close(20), /usage background drain timed out/);
    const [pending] = await h.pool.query<any[]>('SELECT result_state FROM bz_usage_billing_requests');
    assert.equal(pending[0].result_state, 'pending');
    await lock.rollback();
    await h.kernel.close(2000);
    const [done] = await h.pool.query<any[]>('SELECT result_state,billing_state FROM bz_usage_billing_requests');
    assert.equal(done[0].result_state, 'complete'); assert.equal(done[0].billing_state, 'settled'); assert.equal(h.state.calls, 1);
  } finally { await lock.rollback(); lock.release(); await h.close(); }
});

test('two Kernels with the same original operation ID own separate background work and pools', { skip: !enabled }, async () => {
  const one = await fixture(), operationId = randomUUID();
  let closeTwo: (() => Promise<void>) | undefined;
  try {
    const two = await fixture(); closeTwo = two.close;
    assert.equal((await one.request(operationId)).status, 202); assert.equal((await two.request(operationId)).status, 202);
    await until(() => one.state.calls === 1 && two.state.calls === 1, 'Synthetic providers did not start');
    await assert.rejects(one.kernel.close(10), /usage background drain timed out/);
    one.providerGate.release();
    await one.kernel.close(2000);
    assert.equal(two.kernel.isClosing(), false);
    assert.equal((await two.request(operationId)).status, 202); assert.equal(two.state.calls, 1);
    const [pending] = await two.pool.query<any[]>('SELECT result_state FROM bz_usage_billing_requests');
    assert.equal(pending[0].result_state, 'pending');
    await assert.rejects(two.kernel.close(10), /usage background drain timed out/);
    two.providerGate.release(); await two.kernel.close(2000);
    for (const h of [one, two]) {
      const [rows] = await h.pool.query<any[]>('SELECT COUNT(*) n FROM bz_usage_billing_ledger');
      assert.equal(Number(rows[0].n), 1); assert.equal(h.state.calls, 1);
    }
  } finally { await one.close(); await closeTwo?.(); }
});

test('Kernel tracks response cleanup, reconciliation and reference-price SQL refresh, and stops new maintenance', { skip: !enabled }, async () => {
  const h = await fixture(), cleanupGate = gate(), reconciliationGate = gate(), priceGate = gate();
  const cleanup = BillingRepository.prototype.cleanupExpiredResponses, reconcile = BillingRepository.prototype.reconcilePendingUsage;
  let kernelRepository: UsageRepository | undefined, cleanupEntered = false, reconcileEntered = false, priceCalls = 0;
  BillingRepository.prototype.cleanupExpiredResponses = async function (now) {
    kernelRepository = this.repository; cleanupEntered = true; await cleanupGate.promise; return cleanup.call(this, now);
  };
  BillingRepository.prototype.reconcilePendingUsage = async function () {
    reconcileEntered = true; await reconciliationGate.promise; return reconcile.call(this);
  };
  let refresh: Promise<unknown> | undefined;
  try {
    assert.equal((await h.api('/usage/v1/model/tools')).status, 200);
    await until(() => cleanupEntered && reconcileEntered, 'Gateway maintenance was not registered');
    assert.ok(kernelRepository);
    const pricing = new ReferencePricing(kernelRepository, async () => {
      priceCalls++; await priceGate.promise;
      return new Response(JSON.stringify({ data: { endpoints: [{ tag: 'synthetic', pricing: { prompt: '1', completion: '1' } }] } }), { status: 200 });
    });
    await h.pool.query('INSERT INTO bz_usage_price_snapshots VALUES(?,?,?)', [createHash('sha256').update('chat:synthetic/refresh').digest('hex'),
      JSON.stringify({ fetchedAt: 1, items: [{ id: 'synthetic', pricing: { source: 'openrouter', modelId: 'synthetic/refresh', endpointId: 'synthetic', currency: 'USD', fetchedAt: 1,
        lines: [{ billable: 'prompt', unit: 'token', costUsd: '1' }, { billable: 'completion', unit: 'token', costUsd: '1' }] } }] }), 1]);
    const cached = await pricing.inspect({ source: 'openrouter', kind: 'chat', modelId: 'synthetic/refresh', endpointId: 'synthetic' });
    assert.equal(cached.availability.state, 'ready', 'Stale cached quote returns without waiting for refresh');
    await until(() => priceCalls === 1, 'Reference refresh did not start');
    refresh = pricing.catalog('chat', 'synthetic/refresh', true); // joins the already detached refresh
    await assert.rejects(h.kernel.close(10), /usage background drain timed out/);
    await kernelRepository.getPool().query('SELECT 1');
    await assert.rejects(pricing.catalog('chat', 'synthetic/new-refresh', true), /同步已停止/);
    assert.equal(kernelRepository.backgroundWork.startMaintenance('response-cleanup', async () => { throw new Error('must not run'); }), null);
    cleanupGate.release(); reconciliationGate.release();
    await assert.rejects(h.kernel.close(10), /usage background drain timed out/);
    priceGate.release(); await refresh;
    await h.kernel.close(2000);
    const [saved] = await h.pool.query<any[]>('SELECT snapshot_json FROM bz_usage_price_snapshots WHERE cache_key=?', [createHash('sha256').update('chat:synthetic/refresh').digest('hex')]);
    const snapshot = typeof saved[0].snapshot_json === 'string' ? JSON.parse(saved[0].snapshot_json) : saved[0].snapshot_json;
    assert.equal(saved.length, 1); assert.ok(Number(snapshot.fetchedAt) > 1); assert.equal(priceCalls, 1); assert.equal(h.state.calls, 0);
  } finally {
    cleanupGate.release(); reconciliationGate.release(); priceGate.release(); await refresh?.catch(() => {});
    BillingRepository.prototype.cleanupExpiredResponses = cleanup; BillingRepository.prototype.reconcilePendingUsage = reconcile;
    await h.close();
  }
});

for (const kind of ['response-cleanup', 'usage-reconciliation'] as const) {
  test(`Kernel individually drains gateway ${kind} before closing its pool`, { skip: !enabled }, async () => {
    const h = await fixture(), workGate = gate();
    const cleanup = BillingRepository.prototype.cleanupExpiredResponses, reconcile = BillingRepository.prototype.reconcilePendingUsage;
    let entered = false, kernelRepository: UsageRepository | undefined;
    if (kind === 'response-cleanup') BillingRepository.prototype.cleanupExpiredResponses = async function (now) {
      entered = true; kernelRepository = this.repository; await workGate.promise; return cleanup.call(this, now);
    };
    else BillingRepository.prototype.reconcilePendingUsage = async function () {
      entered = true; kernelRepository = this.repository; await workGate.promise; return reconcile.call(this);
    };
    try {
      assert.equal((await h.api('/usage/v1/model/tools')).status, 200);
      await until(() => entered, 'Gateway background SQL did not start');
      await assert.rejects(h.kernel.close(10), /usage background drain timed out/);
      assert.ok(kernelRepository); await kernelRepository.getPool().query('SELECT 1');
      workGate.release(); await h.kernel.close(2000);
      assert.equal(h.state.calls, 0);
    } finally {
      workGate.release(); BillingRepository.prototype.cleanupExpiredResponses = cleanup; BillingRepository.prototype.reconcilePendingUsage = reconcile;
      await h.close();
    }
  });
}

test('Kernel HTTP: signed embedded chat bills two staff to one shop, isolates history and rejects expired or depleted access', { skip: !enabled }, async t => {
  const h = await fixture();
  try {
    h.providerGate.release();
    const entry = 'pub_billingtest', path = '/chat/' + entry, route = 'synthetic-billed';
    const clientKey = await new ClientRepository(() => h.pool).create({ app_id: 'shop-host', name: 'Synthetic host',
      allowed_routes: [route], allowed_channels: [], rate_limit_per_min: 0, enabled: true });
    await new RouteRepository(() => h.pool).create({ route_key: route, name: 'Test billing', target: 'llm', enabled: true,
      target_config: {}, profile: 'readonly', session_policy: 'new' });
    const createOrg = (id: string) => h.repository.createAccount({ requestId: randomUUID(), sourceOwner: 'hub', sourceId: id,
      kind: 'organization', label: id, userId: h.user.session.userId });
    const shop = await createOrg('shop-a'), other = await createOrg('shop-b');
    const identity = getUsageIdentity(h.repository);
    const issuer = await identity.createIssuer({ id: 'test-chat-host', label: 'Synthetic POS', permissions: ['identity:exchange'],
      account_ids: [shop.id, other.id], service_ids: ['synthetic-chat'] });
    await new ChatConfigRepository(() => h.pool).create({ entry_key: entry, route_key: route, name: 'Shop helper', enabled: true,
      allowed_origins: [], rate_limit_per_min: 500, ticket_client: 'shop-host', billing: { mode: 'usage_plan', issuer_id: issuer.issuer.id,
        service_id: 'synthetic-chat', account_kind: 'organization', organization_bindings: [
          { organization_id: 'A', account_id: shop.id }, { organization_id: 'B', account_id: other.id }] } });
    const tokens = getBillingRepository(h.repository);
    await tokens.putPlan({ id: 'two-replies', label: 'Synthetic two replies', expected_revision: 0,
      config: { mode: 'credits', serviceIds: ['synthetic-chat'], priceUsd: 0.04, multiplier: 1, duration: { unit: 'day', count: 1 } } });
    await tokens.grant(shop.id, { request_key: randomUUID(), plan_id: 'two-replies', expected_revision: 0 });

    async function http(url: string, body?: unknown, token?: string) {
      const response = await fetch(h.base + url, { method: body === undefined ? 'GET' : 'POST',
        headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      return { status: response.status, body: await response.json() as Record<string, any> };
    }
    async function member(uid: string, organization: 'A' | 'B') {
      const scope = { tenant: 'synthetic', subject: uid, service_id: 'synthetic-chat', model_access: 'token_gateway' };
      const personal = await http('/usage/v1/sessions/exchange', { ...scope, request_key: randomUUID() }, issuer.credential!);
      assert.equal(personal.status, 200);
      const accountId = organization === 'A' ? shop.id : other.id;
      await h.repository.setMembership({ requestId: randomUUID(), accountId, userId: personal.body.session.userId,
        state: 'active', expectedRevision: 0, actor: 'hub' });
      const exchanged = await http('/usage/v1/sessions/exchange', { ...scope, request_key: randomUUID(), chat_entry: entry, organization_id: organization }, issuer.credential!);
      assert.equal(exchanged.status, 200, JSON.stringify({ error: exchanged.body.error }));
      assert.equal(exchanged.body.session.accountId, accountId);
      // Exercise the PHP SDK on the host side. Only synthetic data enters its stdin. Never write tickets to disk or logs.
      const sign = (alias: string) => execFileSync('php', ['-r',
        'require "sdk/php7/src/Ticket.php"; $i=json_decode(stream_get_contents(STDIN),true); echo \\Bailing\\Connect\\Ticket::signBilling($i[0],$i[1],$i[2],$i[3],$i[4]);'],
        { input: JSON.stringify([clientKey, uid, entry, exchanged.body.session, alias]), encoding: 'utf8' });
      return { uid, userId: personal.body.session.userId, ticket: sign(organization), sign };
    }
    const a = await member('synthetic-A', 'A'), b = await member('synthetic-B', 'A'), c = await member('synthetic-A', 'B');
    const submit = (ticket: string, message: string, key: string) => http(path, { ticket, message, request_key: key, visitor_id: 'same-browser', thread_id: 'same-thread' });
    const result = (ticket: string, job: string) => http(path + '/jobs/' + job + '/result', { ticket });
    const wait = async (ticket: string, job: string) => {
      for (let n = 0; n < 100; n++) {
        const checked = await result(ticket, job);
        assert.equal(checked.status, 200);
        if (checked.body.done) return checked.body;
        await delay(20);
      }
      throw Error('Billed chat job did not complete');
    };
    const history = (ticket: string) => http(path + '/history', { ticket, visitor_id: 'same-browser', thread_id: 'same-thread' });

    assert.equal((await submit('', 'Missing', 'first')).status, 401);
    assert.equal((await submit(a.sign('B'), 'Wrong store', 'first')).status, 403);
    const [one, replay] = await Promise.all([submit(a.ticket, 'Staff A question', 'first'), submit(a.ticket, 'Staff A question', 'first')]);
    assert.equal(one.status, 200, JSON.stringify({ error: one.body.error }));
    assert.equal(replay.status, 200, JSON.stringify({ error: replay.body.error }));
    const ja = one.body.job_id;
    assert.ok(ja); assert.equal(replay.body.job_id, ja);
    assert.equal((await wait(a.ticket, ja)).reply, 'Synthetic output');
    assert.equal((await submit(a.ticket, 'Conflicting body', 'first')).status, 409);
    assert.equal((await result(b.ticket, ja)).status, 404);
    assert.equal((await result(c.ticket, ja)).status, 404);
    assert.equal((await http(path + '/events/' + ja)).status, 404);
    assert.equal((await http(path + '/thread')).status, 403);
    assert.equal((await history(c.ticket)).body.messages.length, 0);
    const two = await submit(b.ticket, 'Staff B question', 'first');
    assert.equal(two.status, 200);
    const jb = two.body.job_id;
    assert.notEqual(ja, jb);
    assert.equal((await wait(b.ticket, jb)).reply, 'Synthetic output');
    const ha = await history(a.ticket), hb = await history(b.ticket);
    assert.equal(ha.status, 200); assert.equal(hb.status, 200);
    assert.ok(ha.body.messages.some((m: { t:string }) => m.t === 'Staff A question'));
    assert.ok(ha.body.messages.every((m: { t:string }) => m.t !== 'Staff B question'));
    assert.ok(hb.body.messages.some((m: { t:string }) => m.t === 'Staff B question'));
    assert.ok(hb.body.messages.every((m: { t:string }) => m.t !== 'Staff A question'));
    const results = await tokens.listRequests(shop.id);
    assert.deepEqual(results.items.map(r => r.operation_id).sort(), [`chat:${ja}:1`, `chat:${jb}:1`].sort());
    for (const r of results.items) {
      const belongsToA = r.operation_id === `chat:${ja}:1`;
      assert.equal(r.account_id, shop.id); assert.equal(r.user_id, belongsToA ? a.userId : b.userId);
      assert.equal(r.billing_state, 'settled'); assert.equal(r.billed_usd, 0.02);
      t.diagnostic(JSON.stringify({ operation_id: r.operation_id, account_id: 'fixture-shop-A', user_id: belongsToA ? 'fixture-staff-A' : 'fixture-staff-B', billing_state: r.billing_state }));
    }
    assert.equal((await tokens.summary(shop.id)).consumedUsd, 0.04);
    const empty = await submit(a.ticket, 'After depletion', 'second');
    assert.equal((await wait(a.ticket, empty.body.job_id)).code, 'ALLOWANCE_INSUFFICIENT');
    // Move the synthetic grant into the past. The DB-clock admission decision must beat even a recently signed ticket.
    await h.pool.query('UPDATE bz_usage_billing_grants SET starts_at=?,expires_at=? WHERE account_id=?',
      [Date.now() - 2 * 86400000, Date.now() - 86400000, shop.id]);
    const expired = await submit(a.ticket, 'After expiry', 'third');
    assert.equal((await wait(a.ticket, expired.body.job_id)).code, 'SUBSCRIPTION_EXPIRED');
    await h.repository.setMembership({ requestId: randomUUID(), accountId: shop.id, userId: b.userId, state: 'revoked', expectedRevision: 1, actor: 'hub' });
    assert.equal((await result(b.ticket, jb)).status, 403);
    assert.equal((await history(b.ticket)).status, 403);
    assert.equal((await submit(b.ticket, 'After revocation', 'fourth')).status, 403);
    assert.equal(h.state.calls, 2);
    // A remote executor must not claim a billed job if an operator later reclassifies the llm target.
    const store = new MysqlStore(h.kernel.config.state.mysql, { get: async () => h.pool, close: async () => {} });
    await store.init();
    const original = (await store.getJob(ja))!;
    const serialized = JSON.stringify(original);
    assert.ok(!serialized.includes(a.ticket) && !serialized.includes(clientKey) && !serialized.includes(issuer.credential!));
    assert.ok(!serialized.includes('bhu_s_'), 'Usage bearer credentials must stay out of the job');
    await store.createJob({ ...original, job_id: randomUUID(), request_id: randomUUID(), status: 'queued' });
    assert.equal(await store.claimNextJob(['llm'], 'synthetic-executor', 1000), null);
    assert.ok((await store.claimNextInhubJob(['llm'], 'synthetic-inhub', 1000))?.dispatch?.chat_billing_bound);
  } finally {
    await h.close();
  }
});

test('Kernel HTTP: account-plan widget bills the signed payer, renews tickets, and isolates each visitor', { skip: !enabled }, async () => {
  const h = await fixture();
  try {
    const capabilities = await h.api('/usage/v2/capabilities');
    assert.equal(capabilities.status, 200);
    assert.equal(capabilities.body.schema, 'bailing.account-capabilities.v2');
    assert.equal(capabilities.body.supported, true);
    h.providerGate.release();
    const entry = 'pub_externalpayer', route = 'external-chat', service = 'synthetic-chat', source = 'widget-source';
    const clientKey = await new ClientRepository(() => h.pool).create({ app_id: 'widget-host', name: 'Synthetic host',
      allowed_routes: [route], allowed_channels: [], rate_limit_per_min: 0, enabled: true });
    await new RouteRepository(() => h.pool).create({ route_key: route, name: 'Test chat', target: 'llm', enabled: true,
      target_config: {}, profile: 'readonly', session_policy: 'new' });
    const permissions = ['accounts:use', 'accounts:grant', 'usage:read'];
    const issuer = await getUsageIdentity(h.repository).createIssuer({ id: source, label: 'Fixture', permissions, service_ids: [service] });
    const plan = 'widget-plan', account = '共享/003', other = '共享/004';
    await getBillingRepository(h.repository).putPlan({ id: plan, label: 'Two questions', expected_revision: 0, config: {
      mode: 'credits', serviceIds: [service], priceUsd: 0.04, multiplier: 1, duration: { unit: 'day', count: 1 },
    } });
    await setBillingPolicy(h.repository, source, { request_key: 'policy', expected_revision: 0, permissions,
      service_ids: [service], account_ids: [], plan_ids: [plan] }, 'fixture-admin');
    const policy = { mode: 'account_plan' as const, issuer_id: source, service_id: service };
    const entries = new ChatConfigRepository(() => h.pool);
    for (const id of [entry,'pub_fixedpayer']) {
      await entries.create({ entry_key: id, name: id, allowed_origins: [], enabled: true, rate_limit_per_min: 500,
        route_key: route, ticket_client: 'widget-host', billing: id === entry ? policy : { ...policy, account_id: account } });
    }
    async function http(path: string, body?: unknown, issuerToken?: string, method = body === undefined ? 'GET' : 'POST') {
      const response = await fetch(h.base + path, { method, headers: { 'content-type': 'application/json',
        ...(issuerToken ? {authorization: 'Bearer ' + issuerToken} : {}) }, ...(body === undefined ? {} : {body: JSON.stringify(body)}) });
      return {status: response.status, body: await response.json() as Record<string, any>};
    }
    for (const id of [account,other]) {
      const grant = await http('/usage/v2/billing/grants', {request_key: 'grant:' + (id===account?'1':'2'), account_id: id, plan_id: plan}, issuer.credential!);
      assert.equal(grant.status,200,JSON.stringify(grant.body.error));
    }
    async function session(id: string, visitor: string, sdk = 'php') {
      const r = await http('/usage/v2/model-tickets', { account_id: id, actor_ref: visitor, request_key: randomUUID(), service_id: service }, issuer.credential!);
      assert.equal(r.status,200,JSON.stringify(r.body.error));
      function sign(entryKey: string, claims = r.body) {
        return execFileSync('php', ['-r',
          'require $argv[1]; $i=json_decode(stream_get_contents(STDIN),true); echo \\Bailing\\Connect\\Ticket::signAccountTicket($i[0],$i[1],$i[2]);',
          'sdk/' + sdk + '/src/Ticket.php'], { input: JSON.stringify([clientKey, entryKey, claims]), encoding: 'utf8' });
      }
      const ticket = sign(entry);
      const envelope = JSON.parse(Buffer.from(ticket.split('.')[1]!, 'base64url').toString());
      assert.deepEqual(envelope.billing, {issuer_id: source, account_id: id, ticket_id: r.body.id});
      assert.equal(envelope.uid,visitor);
      assert.ok(!JSON.stringify(envelope).includes(r.body.credential));
      return {ticket, id:r.body.id, sign, metadata:r.body};
    }
    const alice = await session(account, 'visitor-A'), bob = await session(account, 'visitor-B','php7'), otherPayer = await session(other, 'visitor-A');
    const path = '/chat/' + entry;
    const config = await http(path + '/config');
    assert.equal(config.body.billing.mode, 'account_plan'); assert.equal(config.body.billing.ticket_version, 3);
    const submit = (ticket: string, requestKey = 'order', text = 'A question') =>
      http(path, {ticket, thread_id: 'shared-browser', request_key: requestKey, message: text});
    const result = (ticket: string, job: string) => http(path + '/jobs/' + job + '/result', {ticket});
    const history = (ticket: string) => http(path + '/history', {ticket, thread_id: 'shared-browser'});
    const positive = await submit(alice.ticket);
    assert.equal(positive.status, 200, JSON.stringify(positive.body.error));
    const job = positive.body.job_id;
    assert.ok(job);
    for (let i = 0; i < 100; i++) {
      const r = await result(alice.ticket, job);
      assert.equal(r.status,200,JSON.stringify(r.body.error));
      if (r.body.done) { assert.equal(r.body.reply, 'Synthetic output',JSON.stringify(r.body)); break; }
      await delay(30);
    }
    const renewed = await session(account, 'visitor-A');
    assert.equal((await result(renewed.ticket,job)).body.reply,'Synthetic output');
    assert.equal((await submit(renewed.ticket)).body.job_id,job);
    assert.equal((await submit(renewed.ticket,'order','Changed')).status,409);
    for (const session of [bob,otherPayer]) {
      assert.equal((await result(session.ticket,job)).status,404);
      assert.deepEqual((await history(session.ticket)).body.messages,[]);
    }
    assert.ok((await history(renewed.ticket)).body.messages.some((m: {t:string}) => m.t === 'A question'));
    assert.equal((await submit(alice.sign(entry,{...alice.metadata,actor_ref:'visitor-B'}))).status,403);
    assert.equal((await http('/chat/pub_fixedpayer/history',{ticket:otherPayer.sign('pub_fixedpayer'),thread_id:'shared-browser'})).status,403);
    assert.equal((await http('/chat/pub_fixedpayer/history',{ticket:alice.sign('pub_fixedpayer'),thread_id:'shared-browser'})).status,200);
    const summary = await http('/usage/v2/billing/summary?account_id='+encodeURIComponent(account),undefined,issuer.credential!);
    assert.equal(summary.status,200);
    const op = await http('/usage/v2/model/requests/chat:'+job+':1',undefined,renewed.metadata.credential);
    assert.equal(op.status,200,JSON.stringify(op.body.error));
    assert.equal(op.body.actor_type,'account_credential'); assert.equal(op.body.actor_ref,'visitor-A'); assert.equal(op.body.user_id,null);
    assert.equal(op.body.account_id,account); assert.equal(op.body.billing_state,'settled'); assert.equal(op.body.billed_usd,0.02);
    assert.equal(h.state.calls,1);
    assert.equal((await http('/usage/v2/model-tickets/'+alice.id,undefined,issuer.credential!,'DELETE')).status,200);
    assert.deepEqual((await h.pool.query('SELECT id FROM bz_usage_users WHERE issuer_id=?',[source]))[0], []);
    assert.deepEqual((await h.pool.query('SELECT m.user_id FROM bz_usage_members m JOIN bz_usage_external_accounts x ON x.account_id=m.account_id WHERE x.issuer_id=?',[source]))[0], []);
    assert.equal((await history(alice.ticket)).status,401);
    assert.equal((await result(renewed.ticket,job)).status,200);
  } finally { await h.close(); }
});
