import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import type { RowDataPacket } from 'mysql2/promise';
import { UsageIssuerClient } from '../../../sdk/node/src/usage.mjs';
import type { UsageIssuerPermission } from './identity';
import { createUsageTestHarness } from './test-harness';

function exercisePhp(pkg: 'php' | 'php7', inputs: Record<string,string>): Promise<{ grantId: string; runtime: string }> {
  const binary = process.env[pkg === 'php7' ? 'BAILING_SDK_PHP7_BINARY' : 'BAILING_SDK_PHP_BINARY'] || 'php';
  const fixture = fileURLToPath(new URL('./test-fixtures/external-account-sdk.php', import.meta.url));
  return new Promise((resolve, reject) => {
    const child = spawn(binary, [fixture, pkg], { stdio: ['pipe','pipe','pipe'] });
    let output = '', error = '';
    child.stdout.setEncoding('utf8').on('data', chunk => { output += chunk; });
    child.stderr.setEncoding('utf8').on('data', chunk => { error += chunk; });
    child.once('error', reject);
    child.once('close', code => {
      if (code !== 0) { reject(new Error('Synthetic ' + pkg + ' HTTP fixture failed: ' + error.replace(/bhu_[a-z]_[A-Za-z0-9_-]+/g, '[redacted]'))); return; }
      try { resolve(JSON.parse(output)); } catch { reject(new Error('Invalid synthetic PHP receipt')); }
    });
    child.stdin.end(JSON.stringify(inputs));
  });
}

test('v2 SDK management and model calls against Core HTTP', { skip: process.env.BAILING_USAGE_TEST_MYSQL !== '1', timeout: 60_000 }, async t => {
  const permissions: UsageIssuerPermission[] = ['accounts:grant','accounts:keys','accounts:use','usage:read'];
  const h = await createUsageTestHarness({ issuerPermissions: permissions });
  const planId = 'sdk-standard';
  try {
    await h.tokens.putPlan({ id: planId, label: 'Synthetic SDK plan', expected_revision: 0, config: {
      mode: 'credits', priceUsd: 100, multiplier: 1, serviceIds: [h.service.id], duration: { unit: 'month', count: 1 },
    } });
    const policy = await h.request('/admin/api/usage/issuers/synthetic-product/billing-policy', 'synthetic-admin', 'PUT', {
      request_key: 'sdk-policy', expected_revision: 0, permissions, service_ids: [h.service.id], plan_ids: [planId], account_ids: [],
    });
    assert.equal(policy.status, 200);
    for (const pkg of ['php7', 'php'] as const) {
      await t.test(pkg + ' grants and retries an order, calls both model credentials, then rotates and revokes', async t => {
        const before = h.state.calls;
        const result = await exercisePhp(pkg, { baseUrl: h.baseUrl, issuerToken: h.issuerToken, serviceId: h.service.id, planId,
          accountId: pkg + ': 测试/A?&2' });
        t.diagnostic('PHP runtime ' + result.runtime);
        await h.tokens.drainSettlements();
        const [[ledger]] = await h.pool.query<RowDataPacket[]>('SELECT COUNT(*) AS entries,SUM(billed_usd) AS billed FROM bz_usage_billing_ledger WHERE grant_id=?', [result.grantId]);
        assert.equal(h.state.calls - before, 2);
        assert.equal(Number(ledger?.entries), 2);
        assert.equal(Number(ledger?.billed), 50);
      });
    }
    await t.test('Node management client handles grant and rotation replays and redacted metadata', async () => {
      const client = new UsageIssuerClient({ baseUrl: h.baseUrl, issuerToken: h.issuerToken });
      assert.deepEqual((await client.listAccountPlans()).items.map(plan => plan.id), [planId]);
      const accountId = 'node: 测试/A?&2';
      const grantInput = { account_id: accountId, plan_id: planId, request_key: 'node-order' };
      const grant = await client.grantAccountPlan(grantInput);
      assert.equal(grant.outcome, 'granted');
      assert.deepEqual(await client.grantAccountPlan(grantInput), grant);
      assert.equal((await client.getAccountPlanSummary(accountId)).grant?.id, grant.grant.id);
      const ticket = await client.issueAccountTicket({ account_id: accountId, request_key: 'node-ticket' });
      const ticketInfo = await client.getAccountTicket(ticket.id);
      assert.equal(ticketInfo.kind, 'ticket');
      assert.equal(ticketInfo.account_id, accountId);
      assert.ok(!('credential' in ticketInfo));
      assert.equal((await client.revokeAccountTicket(ticket.id)).state, 'revoked');
      const key = await client.issueAccountModelKey({ account_id: accountId, request_key: 'node-key', service_id: h.service.id });
      const rotation = { request_key: 'node-rotate', expected_revision: key.revision };
      const rotated = await client.rotateAccountModelKey(key.id, rotation);
      assert.ok(rotated.credential !== key.credential);
      assert.ok((await client.rotateAccountModelKey(key.id, rotation)).credential === rotated.credential);
      const info = await client.getAccountModelKey(key.id);
      assert.equal(info.revision, 2);
      assert.equal(info.kind, 'key');
      assert.ok(!('credential' in info));
      assert.equal((await client.revokeAccountModelKey(key.id)).state, 'revoked');
      assert.equal((await client.getAccountModelKey(key.id)).state, 'revoked');
    });
  } finally { await h.close(); }
});
