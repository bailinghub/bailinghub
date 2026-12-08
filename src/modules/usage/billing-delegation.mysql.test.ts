import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createUsageTestHarness } from './test-harness';

type Json = Record<string, any>;
type Harness = Awaited<ReturnType<typeof createUsageTestHarness>>;

async function php(h: Harness, action: 'grant' | 'summary' | 'reset' | 'prepare-example-reset' | 'send-example', accountId: string, body?: Json): Promise<Json> {
  return new Promise((resolve, reject) => {
    const path = fileURLToPath(new URL('../../../sdk/php7/tests/delegation-core-http.php', import.meta.url));
    const child = spawn(process.env.BAILING_SDK_PHP7_BINARY || 'php', [path], { stdio: ['pipe', 'pipe', 'pipe'] });
    let output = '', diagnostics = '';
    child.stdout.on('data', chunk => { output += chunk; });
    child.stderr.on('data', chunk => { diagnostics += chunk; });
    child.on('error', reject);
    child.on('close', code => {
      if (code !== 0) return reject(new Error('Synthetic PHP call failed: ' + diagnostics));
      try { resolve(JSON.parse(output)); } catch { reject(new Error('Unexpected synthetic PHP output')); }
    });
    child.stdin.end(JSON.stringify({ base_url: h.baseUrl, issuer_token: h.issuerToken, action, account_id: accountId, body }));
  });
}

test('issuer policy and delegated billing: HTTP, MySQL ledger and PHP transport', {
  skip: process.env.BAILING_USAGE_TEST_MYSQL !== '1', timeout: 90_000,
}, async t => {
  const h = await createUsageTestHarness({ issuerPermissions: ['identity:exchange', 'identity:revoke', 'usage:read'] });
  const receipts: Record<string, unknown> = {};
  const admin = 'synthetic-admin', issuer = 'synthetic-product', actor = 'issuer:' + issuer;
  const standard = 'synthetic-standard', premium = 'synthetic-premium';
  const sourcePath = '/admin/api/usage/issuers/' + issuer;
  const clientPath = (id: string, action: string) => '/usage/v1/external/billing/accounts/' + id + '/' + action;
  async function call(path: string, token: string, method = 'GET', body?: Json) {
    const result = await h.request(path, token, method, body);
    assert.equal(result.status, 200, JSON.stringify({ path, status: result.status, error: result.body.error }));
    return result.body;
  }
  async function denied(key: string, path: string, body: Json, expected: string) {
    const result = await h.request(path, h.issuerToken, 'POST', body);
    assert.ok(result.status >= 400 && result.status < 500, JSON.stringify(result));
    assert.equal(result.body.error, expected);
    receipts[key] = { status: result.status, body: result.body };
  }
  function facts(s: Json) {
    return { accountId: s.accountId, planId: s.grant?.planId, grantId: s.grant?.id, revision: s.grant?.revision,
      availableUsd: s.availableUsd, currentPeriodConsumedUsd: s.currentPeriodConsumedUsd, expiresAt: s.expiresAt };
  }
  async function threeViews(accountId: string, memberToken: string) {
    const result = await php(h, 'summary', accountId);
    assert.ok(result.result, JSON.stringify(result));
    const operator = await call('/admin/api/usage/billing/accounts/' + accountId + '/summary', admin);
    const member = await call('/usage/v1/model/summary', memberToken);
    assert.deepEqual(facts(result.result), facts(operator));
    assert.deepEqual(facts(result.result), facts(member));
    return facts(result.result);
  }
  async function use(credential: string) {
    await call('/usage/v1/model/requests', credential, 'POST', {
      operation_id: randomUUID(), messages: [{ role: 'user', content: 'Synthetic fixture request' }],
    });
    await h.tokens.drainSettlements();
  }
  async function journal(accountId: string) {
    const [entries] = await h.pool.query<any[]>(
      'SELECT request_id,grant_id,billed_usd FROM bz_usage_billing_ledger WHERE account_id=? ORDER BY id', [accountId]);
    return entries;
  }
  try {
    const secondModel = await h.repository.putService({ id: 'synthetic-secondary', label: 'Synthetic secondary model',
      config: h.service.config, expectedRevision: 0 });
    const serviceIds = [h.service.id, secondModel.id];
    for (const [id, allowance] of [[standard, 100], [premium, 125]] as const) {
      await h.tokens.putPlan({ id, label: id, expected_revision: 0, config: {
        mode: 'periodic', priceUsd: allowance, periodAllowanceUsd: allowance, periodUnit: 'week', multiplier: 1,
        serviceIds, duration: { unit: 'month', count: 1 },
      } });
    }
    const alice = await h.seedUser({ grant: false }), bob = await h.seedUser({ grant: false });
    const outside = await h.seedUser({ grant: false });
    const prior = await h.tokens.grant(alice.accountId, { request_key: 'legacy-hub-premium', expected_revision: 0, plan_id: premium });
    await use(alice.token);
    const initial = await threeViews(alice.accountId, alice.token);
    assert.equal(initial.availableUsd, 100);
    const aliceHistory = await journal(alice.accountId);
    assert.equal(aliceHistory.length, 1);
    const organization = await call('/admin/api/usage/accounts', admin, 'POST', {
      request_key: 'organization-create', source_id: 'organization-fixture', kind: 'organization', label: 'Synthetic organization', user_id: alice.actor.userId,
    });
    await call('/admin/api/usage/accounts/' + organization.id + '/members/' + bob.actor.userId, admin, 'PUT',
      { request_key: 'bob-joins-organization', expected_revision: 0, state: 'active' });
    const foreign = await h.identity.createIssuer({ id: 'synthetic-independent', label: 'Independent issuer',
      permissions: ['identity:exchange', 'entitlements:write', 'allowance:grant', 'usage:read'], service_ids: serviceIds });
    const otherUser = await call('/usage/v1/sessions/exchange', foreign.credential!, 'POST',
      { request_key: 'independent-login', tenant: 'isolated', subject: 'independent-user', service_id: h.service.id });
    const otherId = otherUser.session.accountId;
    await call(clientPath(otherId, 'grant'), foreign.credential!, 'POST', { request_key: 'independent-grant', expected_revision: 0, plan_id: premium });
    const policy = {
      request_key: 'configure-pilot', expected_revision: 0, account_ids: [alice.accountId, bob.accountId, organization.id, otherId],
      plan_ids: [standard], service_ids: serviceIds, permissions: ['identity:exchange', 'identity:revoke', 'entitlements:write', 'allowance:grant', 'usage:read'],
    };
    const delegation = (operations: string[], revision: number) => call(sourcePath + '/billing-delegations/' + alice.accountId, admin, 'PUT',
      { request_key: 'account-delegation-' + revision, expected_revision: revision, operations });

    await t.test('add scope without changing the existing identity, credential or legacy allowance', async () => {
      const catalogBefore = await call('/usage/v1/external/billing/plans', h.issuerToken);
      assert.deepEqual(catalogBefore.items, []);
      const originalPolicy = await call(sourcePath + '/billing-policy', admin);
      assert.equal(originalPolicy.permissions.includes('allowance:grant'), false);
      const applied = await call(sourcePath + '/billing-policy', admin, 'PUT', policy);
      assert.equal(applied.revision, 1);
      assert.equal(applied.issuer_revision, originalPolicy.issuer_revision);
      assert.deepEqual(await call(sourcePath + '/billing-policy', admin, 'PUT', policy), applied);
      const catalog = await call('/usage/v1/external/billing/plans', h.issuerToken);
      assert.deepEqual(catalog.items.map((p: Json) => p.id), [standard]);
      const personal = await call('/usage/v1/sessions/exchange', h.issuerToken, 'POST', {
        tenant: 'synthetic', subject: alice.subject, service_id: h.service.id, request_key: 'alice-personal-reexchange',
      });
      assert.equal(personal.session.accountId, alice.accountId);
      assert.equal(personal.session.userId, alice.actor.userId);
      assert.deepEqual(await threeViews(alice.accountId, alice.token), initial);
      receipts.policy = applied;
      receipts.policyBefore = originalPolicy;
      receipts.catalogPlanIds = catalog.items.map((p: Json) => p.id);
    });

    await t.test('PHP issues only an allowed template for an allowed personal account', async () => {
      const body = { request_key: 'bob-standard', expected_revision: 0, plan_id: standard };
      const before = (await php(h, 'summary', bob.accountId)).result;
      assert.equal(before.management.actions.grant.allowed, true);
      assert.equal(before.management.actions.grant.reason, null);
      assert.deepEqual(before.management.actions.grant.plan_ids, [standard]);
      await denied('premiumGrantDenied', clientPath(bob.accountId, 'grant'), { ...body, request_key: 'bob-premium', plan_id: premium }, 'USAGE_PLAN_NOT_ALLOWED');
      const outsideSummary = (await php(h, 'summary', outside.accountId)).result;
      assert.equal(outsideSummary.management.actions.grant.allowed, false);
      assert.equal(outsideSummary.management.actions.grant.reason, 'USAGE_ACCOUNT_FORBIDDEN');
      await denied('outsideWriteScope', clientPath(outside.accountId, 'grant'), body, 'USAGE_ACCOUNT_FORBIDDEN');
      const granted = (await php(h, 'grant', bob.accountId, body)).result;
      assert.equal(granted.sourceOwner, actor); assert.equal(granted.actorSource, actor);
      assert.equal(granted.operation, 'grant');
      assert.deepEqual((await php(h, 'grant', bob.accountId, body)).result, granted);
      const changedBody = { ...body, expected_revision: granted.revision };
      await denied('changedBodySameKey', clientPath(bob.accountId, 'grant'), changedBody, 'USAGE_IDEMPOTENCY_CONFLICT');
      receipts.personalGrant = await h.request(clientPath(bob.accountId, 'grant'), h.issuerToken, 'POST', body);
      receipts.personalThreeViews = await threeViews(bob.accountId, bob.token);
    });

    await t.test('two members use the same organization allowance, keeping individual usage attribution', async () => {
      const body = { request_key: 'organization-standard', expected_revision: 0, plan_id: standard };
      const [a, b] = await Promise.all([php(h, 'grant', organization.id, body), php(h, 'grant', organization.id, body)]);
      assert.ok(a.result && b.result, JSON.stringify([a,b]));
      assert.deepEqual(a.result, b.result);
      const sessions = [];
      for (const member of [alice, bob]) {
        const scoped = await call('/usage/v1/sessions/exchange', h.issuerToken, 'POST', { tenant: 'synthetic', subject: member.subject,
          account_id: organization.id, service_id: h.service.id, request_key: 'organization-session-' + member.subject });
        assert.equal(scoped.session.accountId, organization.id); assert.equal(scoped.session.userId, member.actor.userId);
        await use(scoped.credential);
        sessions.push(scoped);
      }
      const shared = await threeViews(organization.id, sessions[0]!.credential);
      assert.equal(shared.availableUsd, 50);
      assert.deepEqual(facts(await call('/usage/v1/model/summary', sessions[1]!.credential)), shared);
      const [rows] = await h.pool.query<any[]>('SELECT DISTINCT user_id FROM bz_usage_billing_requests WHERE account_id=?', [organization.id]);
      assert.deepEqual(rows.map(row => row.user_id).sort(), [alice.actor.userId, bob.actor.userId].sort());
      assert.equal((await threeViews(bob.accountId, bob.token)).availableUsd, 100);
      receipts.organizationShared = { shared, distinctUsageUsers: rows.length, personalAvailableUsd: 100 };
    });

    await t.test('advanced entitlement allows a delegated reset without premium issuance or replacement', async () => {
      const reset = { request_key: 'alice-reset', expected_revision: prior.revision };
      const authority = () => php(h, 'summary', alice.accountId).then(result => result.result.management.actions);
      const deniedActions = await authority();
      assert.equal(deniedActions.reset.allowed, false);
      assert.equal(deniedActions.reset.reason, 'USAGE_DELEGATION_REQUIRED');
      await denied('beforeDelegation', clientPath(alice.accountId, 'reset'), { ...reset, request_key: 'reset-before-grant' }, 'USAGE_DELEGATION_REQUIRED');
      await delegation(['reset'], 0);
      assert.deepEqual(await threeViews(alice.accountId, alice.token), initial);
      const actions = await authority();
      assert.equal(actions.reset.allowed, true); assert.equal(actions.replace.allowed, false);
      assert.equal(actions.reset.reason, null);
      assert.equal(actions.replace.reason, 'USAGE_DELEGATION_REQUIRED');
      await denied('replaceWithoutDelegation', clientPath(alice.accountId, 'grant'),
        { request_key: 'not-delegated-replace', expected_revision: prior.revision, plan_id: standard }, 'USAGE_DELEGATION_REQUIRED');
      const example = await php(h, 'prepare-example-reset', alice.accountId, { request_key: reset.request_key });
      const saved = example.result;
      assert.deepEqual(saved, { account_id: alice.accountId, operation: 'reset', body: reset });
      const applied = (await php(h, 'send-example', alice.accountId, saved)).result;
      assert.equal(applied.operation, 'reset'); assert.equal(applied.actorSource, actor);
      assert.equal(applied.sourceOwner, 'hub'); assert.equal(applied.planId, premium);
      assert.equal(applied.expiresAt, prior.expiresAt); assert.equal(applied.revision, prior.revision + 1);
      assert.deepEqual((await php(h, 'send-example', alice.accountId, saved)).result, applied);
      const after = await threeViews(alice.accountId, alice.token);
      assert.equal(after.availableUsd, 125); assert.equal(after.currentPeriodConsumedUsd, 0);
      assert.deepEqual(await journal(alice.accountId), aliceHistory);
      await denied('staleRevision', clientPath(alice.accountId, 'reset'), { ...reset, request_key: 'reset-stale' }, 'USAGE_REVISION_CONFLICT');
      receipts.reset = await h.request(clientPath(alice.accountId, 'reset'), h.issuerToken, 'POST', reset);
      receipts.resetSummary = { before: initial, after, actions };
      receipts.phpExample = { php: example.php_version, saved, replayMatched: true, grantId: applied.id };
    });

    await t.test('replacement checks its destination, keeps hub provenance and supports revocation', async () => {
      await delegation(['replace'], 1);
      const before = (await php(h, 'summary', alice.accountId)).result;
      assert.equal(before.management.actions.replace.allowed, true);
      assert.deepEqual(before.management.actions.replace.plan_ids, [standard]);
      assert.equal(before.management.actions.reset.allowed, false);
      await denied('replacePremiumDenied', clientPath(alice.accountId, 'grant'),
        { request_key: 'change-to-premium', expected_revision: before.grant.revision, plan_id: premium }, 'USAGE_PLAN_NOT_ALLOWED');
      const payload = { request_key: 'replace-standard', expected_revision: before.grant.revision, plan_id: standard };
      const changed = (await php(h, 'grant', alice.accountId, payload)).result;
      assert.equal(changed.operation, 'replace'); assert.equal(changed.actorSource, actor); assert.equal(changed.sourceOwner, 'hub');
      assert.equal(changed.planId, standard); assert.equal(changed.revision, before.grant.revision + 1);
      assert.deepEqual((await php(h, 'grant', alice.accountId, payload)).result, changed);
      const after = await threeViews(alice.accountId, alice.token);
      assert.equal(after.availableUsd, 100); assert.equal(after.expiresAt, changed.expiresAt);
      const revoke = await delegation([], 2);
      assert.equal(revoke.revision, 3);
      assert.deepEqual(await threeViews(alice.accountId, alice.token), after);
      const revokedView = (await php(h, 'summary', alice.accountId)).result.management;
      assert.equal(revokedView.actions.replace.reason, 'USAGE_DELEGATION_REQUIRED');
      await denied('afterRevocation', clientPath(alice.accountId, 'grant'), { ...payload, request_key: 'replace-after-revoke',
        expected_revision: changed.revision }, 'USAGE_DELEGATION_REQUIRED');
      const foreignSummary = (await php(h, 'summary', otherId)).result;
      assert.equal(foreignSummary.grant.sourceOwner, 'issuer:synthetic-independent');
      assert.equal(foreignSummary.management.actions.reset.allowed, false);
      await denied('differentOriginalIssuer', clientPath(otherId, 'reset'),
        { request_key: 'foreign-reset', expected_revision: foreignSummary.grant.revision }, 'USAGE_SOURCE_CONFLICT');
      assert.deepEqual(await journal(alice.accountId), aliceHistory);
      receipts.replace = { phpSdkResult: changed, consistentSummary: after };
      receipts.revoked = revoke;
    });
    await t.test('one audit entry per applied operation, with original owner and acting issuer', async () => {
      const [audit] = await h.pool.query<any[]>('SELECT account_id,operation,request_key,source_owner,actor_source,previous_grant_id,grant_id FROM bz_usage_billing_action_audit WHERE actor_source=? ORDER BY request_key', [actor]);
      assert.deepEqual(audit.map(row => row.request_key), ['alice-reset', 'bob-standard', 'organization-standard', 'replace-standard']);
      const [history] = await h.pool.query<any[]>('SELECT id,plan_id,source_owner,expires_at FROM bz_usage_billing_grants WHERE account_id=? ORDER BY revision', [alice.accountId]);
      assert.equal(history.length, 3); assert.equal(history[0].id, prior.id);
      assert.equal(Number(history[0].expires_at), Number(history[1].expires_at));
      assert.deepEqual(history.map(row => row.source_owner), ['hub', 'hub', 'hub']);
      receipts.audit = audit; receipts.retainedLedger = aliceHistory;
    });
    const output = process.env.BAILING_DELEGATION_TEST_RECEIPTS;
    if (output && receipts.audit && receipts.replace && receipts.resetSummary && receipts.organizationShared && receipts.personalThreeViews && receipts.policy) {
      const [version] = await h.pool.query<any[]>('SELECT VERSION() AS version');
      await writeFile(output, JSON.stringify({ schema: 'local.billing-delegation-acceptance.v1',
        verifiedAt: new Date().toISOString(), fixture: 'synthetic loopback Core / MySQL / PHP SDK',
        node: process.version, mysql: version[0].version, receipts }, null, 2) + '\n');
    }
  } finally { await h.close(); }
});
