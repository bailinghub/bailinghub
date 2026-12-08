import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { createUsageTestHarness } from './test-harness';
import { usageHash } from './repository';
import type { UsageIssuerPermission } from './identity';
import type { BillingPlanConfig, BillingRequest, PriceSnapshot } from './billing-contracts';

const enabled = process.env.BAILING_USAGE_TEST_MYSQL === '1';
const sourceOwner = 'issuer:synthetic-product';
const price: PriceSnapshot = { source: 'openrouter', currency: 'USD', modelId: 'synthetic', endpointId: 'synthetic', fetchedAt: 1,
  lines: [{ billable: 'prompt', unit: 'token', costUsd: '1' }, { billable: 'completion', unit: 'token', costUsd: '1' }] };

async function fixture(mode: 'periodic' | 'credits' = 'periodic', owner = sourceOwner) {
  const h = await createUsageTestHarness();
  let now = Date.now();
  Object.defineProperty(h.tokens, 'now', { value: async () => now });
  const user = await h.seedUser({ grant: false });
  const config: BillingPlanConfig = { mode, priceUsd: 100, multiplier: 1, serviceIds: [h.service.id],
    ...(mode === 'periodic' ? { periodAllowanceUsd: 20, periodUnit: 'week' as const } : {}), duration: { unit: 'day', count: 30 } };
  const plan = await h.tokens.putPlan({ id: 'external-reset', label: 'External reset', expected_revision: 0, config });
  const grant = await h.tokens.grant(user.accountId, { request_key: randomUUID(), plan_id: plan.id, expected_revision: 0, starts_at: now }, owner);
  const path = `/usage/v1/external/billing/accounts/${user.accountId}/reset`;
  const reset = (revision: number, key = randomUUID(), token = h.issuerToken) => h.request(path, token, 'POST', { request_key: key, expected_revision: revision });
  const admit = async () => { const operationId = randomUUID(); return h.tokens.admit({ actor: user.actor, operationId, serviceId: h.service.id,
    conversationId: null, turnId: null, requestHash: usageHash(operationId), expectedServiceRevision: h.service.revision,
    serviceConfig: h.service.config, model: h.service.config.model, priceSnapshot: price }); };
  const dispatch = async () => h.tokens.commitDispatch((await admit()).id, user.actor);
  const finish = (r: BillingRequest, cost: number) => h.tokens.complete(r.id, r.fence!, { response: { output: 'synthetic' }, usage: { inputTokens: cost, outputTokens: 0 } });
  const otherIssuer = (id: string, permissions: UsageIssuerPermission[], accountIds: string[] = [user.accountId]) => h.identity.createIssuer({
    id, label: id, permissions, service_ids: [h.service.id], account_ids: accountIds });
  return { ...h, user, config, plan, grant, path, reset, admit, dispatch, finish, otherIssuer, setNow: (value: number) => { now = value; } };
}

test('external reset issues original allowance with bounded expiry and preserves original requests and late ledger settlement', { skip: !enabled }, async () => {
  const h = await fixture();
  try {
    const admitted = await h.admit(), late = await h.dispatch();
    await h.finish(await h.dispatch(), 20);
    assert.equal((await h.tokens.summary(h.user.accountId)).availableUsd, 0);
    await h.tokens.putPlan({ id: h.plan.id, label: h.plan.label, expected_revision: 1, config: { ...h.config, priceUsd: 999, periodAllowanceUsd: 200 } });
    h.setNow(h.grant.startsAt + 86_400_000);
    const reset = await h.reset(1);
    assert.equal(reset.status, 200);
    assert.equal(reset.body.sourceOwner, sourceOwner);
    assert.equal(reset.body.reset.actor, sourceOwner);
    assert.equal(reset.body.reset.previousGrantId, h.grant.id);
    assert.equal(reset.body.expiresAt, h.grant.expiresAt);
    assert.notEqual(reset.body.id, h.grant.id);
    const current = await h.tokens.summary(h.user.accountId);
    assert.equal(current.availableUsd, 20);
    assert.equal(current.grant!.config.priceUsd, 100);
    assert.equal(current.pendingRequests, 2);
    assert.equal((await h.finish(late, 7)).grantId, h.grant.id);
    // An admission is not a dispatch permit: reset still fences an old, unsent request.
    await assert.rejects(h.tokens.commitDispatch(admitted.id, h.user.actor), { code: 'SERVICE_NOT_ENTITLED' });
    assert.equal((await h.tokens.findRequest(h.user.actor, admitted.operationId))!.grantId, h.grant.id);
    assert.equal((await h.tokens.summary(h.user.accountId)).availableUsd, 20);
    const [pools] = await h.pool.query<any[]>('SELECT consumed_usd FROM bz_usage_billing_periods WHERE grant_id=?', [h.grant.id]);
    assert.equal(Number(pools[0].consumed_usd), 27);
    const [ledger] = await h.pool.query<any[]>('SELECT COUNT(*) AS n FROM bz_usage_billing_ledger WHERE account_id=?', [h.user.accountId]);
    assert.equal(Number(ledger[0].n), 2);
    assert.equal(h.state.calls, 0);
  } finally { await h.close(); }
});

test('external credits reset is idempotent under retries and concurrency and rejects stale revisions', { skip: !enabled }, async () => {
  const h = await fixture('credits');
  try {
    await h.finish(await h.dispatch(), 40);
    const key = randomUUID();
    const [first, replay] = await Promise.all([h.reset(1, key), h.reset(1, key)]);
    assert.equal(first.status, 200); assert.deepEqual(replay.body, first.body);
    await h.finish(await h.dispatch(), 5);
    assert.deepEqual((await h.reset(1, key)).body, first.body);
    assert.equal((await h.tokens.summary(h.user.accountId)).availableUsd, 95);
    assert.equal((await h.reset(2, key)).body.error, 'USAGE_IDEMPOTENCY_CONFLICT');
    assert.equal((await h.reset(1)).body.error, 'USAGE_REVISION_CONFLICT');
    const raced = await Promise.all([h.reset(2), h.reset(2)]);
    assert.equal(raced.filter(r => r.status === 200).length, 1);
    assert.equal(raced.filter(r => r.body.error === 'USAGE_REVISION_CONFLICT').length, 1);
    const summary = await h.tokens.summary(h.user.accountId);
    assert.equal(summary.availableUsd, 100); assert.equal(summary.resetAt, null);
    assert.equal(summary.expiresAt, h.grant.expiresAt);
    const [grants] = await h.pool.query<any[]>('SELECT COUNT(*) AS n FROM bz_usage_billing_grants WHERE account_id=?', [h.user.accountId]);
    assert.equal(Number(grants[0].n), 3);
    // Admin calls keep their original three-argument API and cannot claim this issuer's allowance.
    await assert.rejects(h.tokens.resetAllowance(h.user.accountId, { request_key: randomUUID(), expected_revision: 3 }, 'admin-token'), { code: 'USAGE_SOURCE_CONFLICT' });
  } finally { await h.close(); }
});

test('external reset rejects missing grants, unrelated accounts and other source owners', { skip: !enabled }, async () => {
  const h = await fixture('periodic', 'hub');
  try {
    assert.equal((await h.reset(1)).body.error, 'USAGE_SOURCE_CONFLICT');
    const noPlan = await h.seedUser({ grant: false });
    const emptyPath = `/usage/v1/external/billing/accounts/${noPlan.accountId}/reset`;
    assert.equal((await h.request(emptyPath, h.issuerToken, 'POST', { request_key: randomUUID(), expected_revision: 1 })).body.error, 'SERVICE_NOT_ENTITLED');
    const unrelated = await h.otherIssuer('unrelated', ['entitlements:write', 'allowance:grant'], []);
    assert.equal((await h.reset(1, randomUUID(), unrelated.credential!)).body.error, 'USAGE_ACCOUNT_FORBIDDEN');
    const delegated = await h.otherIssuer('delegated', ['entitlements:write', 'allowance:grant'], [noPlan.accountId]);
    await h.tokens.grant(noPlan.accountId, { request_key: randomUUID(), plan_id: h.plan.id, expected_revision: 0 }, 'issuer:delegated');
    assert.equal((await h.request(emptyPath, h.issuerToken, 'POST', { request_key: randomUUID(), expected_revision: 1 })).body.error, 'USAGE_SOURCE_CONFLICT');
    assert.equal((await h.request(emptyPath, delegated.credential!, 'POST', { request_key: randomUUID(), expected_revision: 1 })).status, 200);
  } finally { await h.close(); }
});

test('external reset requires both write permissions and never accepts actor or source-owner fields from callers', { skip: !enabled }, async () => {
  const h = await fixture();
  try {
    for (const permissions of [['usage:read'], ['entitlements:write'], ['allowance:grant']] as UsageIssuerPermission[][]) {
      const issuer = await h.otherIssuer(`limited-${randomUUID()}`, permissions);
      assert.equal((await h.reset(1, randomUUID(), issuer.credential!)).body.error, 'USAGE_FORBIDDEN');
    }
    for (const field of ['actor', 'sourceOwner', 'source_owner', 'plan_id', 'expires_at']) {
      assert.equal((await h.request(h.path, h.issuerToken, 'POST', { request_key: randomUUID(), expected_revision: 1, [field]: 'hub' })).status, 400);
    }
    for (const body of [{ expected_revision: 1 }, { request_key: randomUUID() }, { request_key: randomUUID(), expected_revision: 0 }]) {
      assert.equal((await h.request(h.path, h.issuerToken, 'POST', body)).status, 400);
    }
    assert.equal((await h.request(h.path, h.issuerToken)).status, 405);
    assert.equal((await h.reset(1, randomUUID(), h.user.token)).status, 401);
    assert.equal((await h.tokens.summary(h.user.accountId)).grant!.revision, 1);
  } finally { await h.close(); }
});

test('external reset checks the current plan service scope instead of trusting an older grant snapshot', { skip: !enabled }, async () => {
  const h = await fixture();
  try {
    const extra = await h.repository.putService({ id: 'additional-service', label: 'Additional service', expectedRevision: 0, config: h.service.config });
    await h.tokens.putPlan({ id: h.plan.id, label: h.plan.label, expected_revision: 1, config: { ...h.config, serviceIds: [h.service.id, extra.id] } });
    assert.equal((await h.reset(1)).body.error, 'USAGE_FORBIDDEN');
    assert.equal((await h.tokens.summary(h.user.accountId)).grant!.revision, 1);
  } finally { await h.close(); }
});

test('external reset rechecks issuer state, revision, permissions and account ownership inside its transaction', { skip: !enabled }, async () => {
  const h = await fixture();
  const direct = () => h.tokens.resetAllowance(h.user.accountId, { request_key: randomUUID(), expected_revision: 1 }, sourceOwner, sourceOwner, 1);
  try {
    await h.pool.query('UPDATE bz_usage_members SET state=\'suspended\' WHERE account_id=?', [h.user.accountId]);
    await assert.rejects(direct(), { code: 'USAGE_ACCOUNT_FORBIDDEN' });
    await h.pool.query('UPDATE bz_usage_members SET state=\'active\' WHERE account_id=?', [h.user.accountId]);
    await h.pool.query('UPDATE bz_usage_issuers SET permissions_json=? WHERE id=?', [JSON.stringify(['entitlements:write']), 'synthetic-product']);
    await assert.rejects(direct(), { code: 'USAGE_FORBIDDEN' });
    await h.pool.query('UPDATE bz_usage_issuers SET permissions_json=? WHERE id=?', [JSON.stringify(['entitlements:write', 'allowance:grant']), 'synthetic-product']);
    await h.identity.controlIssuer('synthetic-product', 1, 'active', true);
    await assert.rejects(direct(), { code: 'USAGE_ISSUER_REQUIRED' });
    assert.equal((await h.reset(1)).status, 401);
    await h.identity.controlIssuer('synthetic-product', 2, 'suspended');
    await assert.rejects(h.tokens.resetAllowance(h.user.accountId, { request_key: randomUUID(), expected_revision: 1 }, sourceOwner, sourceOwner, 3), { code: 'USAGE_ISSUER_REQUIRED' });
    assert.equal((await h.tokens.summary(h.user.accountId)).grant!.revision, 1);
  } finally { await h.close(); }
});

test('external reset cannot revive suspended accounts, paused grants or expired allowances', { skip: !enabled }, async () => {
  const h = await fixture();
  try {
    await h.tokens.control(h.user.accountId, { request_key: randomUUID(), expected_revision: 1, state: 'suspended' }, sourceOwner);
    assert.equal((await h.reset(2)).body.error, 'SERVICE_NOT_ENTITLED');
    await h.tokens.control(h.user.accountId, { request_key: randomUUID(), expected_revision: 2, state: 'active' }, sourceOwner);
    h.setNow(h.grant.expiresAt!);
    assert.equal((await h.reset(3)).body.error, 'SERVICE_NOT_ENTITLED');
    await h.repository.setAccountState({ accountId: h.user.accountId, expectedRevision: 1, requestId: randomUUID(), actor: 'admin-token', state: 'suspended' });
    assert.equal((await h.reset(3)).body.error, 'USAGE_ACCOUNT_SUSPENDED');
  } finally { await h.close(); }
});

test('an issuer revision change while reset waits for the account lock fences the authenticated HTTP request', { skip: !enabled }, async () => {
  const h = await fixture(), connection = await h.pool.getConnection();
  const original = h.tokens.resetAllowance.bind(h.tokens);
  let entered!: () => void;
  const called = new Promise<void>(resolve => { entered = resolve; });
  h.tokens.resetAllowance = (...args) => { entered(); return original(...args); };
  try {
    await connection.beginTransaction();
    await connection.query('SELECT id FROM bz_usage_accounts WHERE id=? FOR UPDATE', [h.user.accountId]);
    // HTTP authentication/ownership checks finish, but the mutation must wait for this lock.
    const pending = h.reset(1);
    await called;
    await connection.query('UPDATE bz_usage_issuers SET revision=revision+1 WHERE id=?', ['synthetic-product']);
    await connection.commit();
    const response = await pending;
    assert.equal(response.status, 401);
    assert.equal(response.body.error, 'USAGE_ISSUER_REQUIRED');
    assert.equal((await h.tokens.summary(h.user.accountId)).grant!.revision, 1);
    const [changes] = await h.pool.query<any[]>("SELECT COUNT(*) AS n FROM bz_usage_changes WHERE JSON_EXTRACT(result_json,'$.reset') IS NOT NULL");
    assert.equal(Number(changes[0].n), 0);
  } finally {
    h.tokens.resetAllowance = original;
    await connection.rollback(); connection.release(); await h.close();
  }
});
