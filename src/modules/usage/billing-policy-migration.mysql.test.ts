import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createPool, type Pool } from 'mysql2/promise';
import { migrateBailingHubCoreSchema } from '../../infrastructure/schema/core-schema-migrator';
import { handleAdminUsageApiFor } from '../../routes/admin-usage';
import { UsageRepository } from './repository';

const enabled = process.env.BAILING_USAGE_TEST_MYSQL === '1';
const baseline = process.env.BAILING_BILLING_POLICY_BASELINE_ROOT;
const added = '069_issuer_billing_policy.sql';
const newTables = ['bz_usage_issuer_billing_policies', 'bz_usage_billing_delegations', 'bz_usage_billing_policy_changes', 'bz_usage_billing_action_audit'];
const originalTables = ['bz_usage_issuers', 'bz_usage_accounts', 'bz_usage_billing_grants', 'bz_usage_billing_heads', 'bz_usage_billing_periods', 'bz_usage_billing_ledger'];

async function snapshot(pool: Pool, tables: string[]) {
  return Promise.all(tables.map(async table => (await pool.query('SELECT * FROM ' + table + ' ORDER BY 1'))[0]));
}

async function verifyOldSchemaResponses(pool: Pool) {
  const repository = new UsageRepository(() => pool);
  const server = createServer(async (req, res) => {
    const permissions = ['usage:read', 'usage:write', 'usage:issuers'];
    if (req.method === 'GET') permissions.push('usage:adjust');
    await handleAdminUsageApiFor(repository, req.method!, req.url!, req, res, { kind: 'admin', via: 'session', permissions });
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/admin/api/usage/issuers/synthetic/';
    for (const suffix of ['billing-policy', 'billing-delegations/user-account']) {
      const missing = await fetch(base + suffix);
      assert.equal(missing.status, 503);
      assert.equal((await missing.json() as { error: string }).error, 'USAGE_UNSUPPORTED');
      const observer = await fetch(base + suffix, { method: 'PUT' });
      assert.equal(observer.status, 403);
      assert.equal((await observer.json() as { error: string }).error, 'USAGE_FORBIDDEN');
    }
  } finally {
    server.closeAllConnections();
    await new Promise<void>((done, reject) => server.close(error => error ? reject(error) : done()));
  }
}

test('official migration 069 preserves the existing issuer, grant, pool and ledger, is replayable, and works on a fresh schema', { skip: !enabled || !baseline }, async () => {
  const fixture = { host: '127.0.0.1', port: 16307, user: 'root', password: '', connectionLimit: 4 };
  const root = createPool(fixture);
  const old = await import(pathToFileURL(resolve(baseline!, 'src/infrastructure/schema/core-schema-migrator.ts')).href);
  try {
    for (const upgrade of [true, false]) {
      const database = 'billing_policy_migration_' + randomUUID().replaceAll('-', '');
      await root.query('CREATE DATABASE ' + database + ' CHARACTER SET utf8mb4 COLLATE utf8mb4_bin');
      const mysql = { ...fixture, database };
      const pool = createPool(mysql);
      const options = { mysql, logger: { log() {}, warn() {} } };
      try {
        if (upgrade) {
          await old.migrateBailingHubCoreSchema(options);
          await verifyOldSchemaResponses(pool);
          const now = Date.now();
          await pool.query('INSERT INTO bz_usage_issuers VALUES(?,?,?,?,?,?,?,?,?,?)',
            ['synthetic', 'synthetic', '0'.repeat(64), 'active', '["usage:read"]', '["service"]', '[]', 1, now, now]);
          await pool.query('INSERT INTO bz_usage_accounts VALUES(?,?,?,?,?,?,?)', ['user-account', 'personal', 'Synthetic', 'active', 1, now, now]);
          await pool.query('INSERT INTO bz_usage_billing_grants VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)',
            ['grant', 'user-account', 'premium', 1, 'Premium', 1, 'active', 'hub', now, now+1000, '{"mode":"credits","priceUsd":10,"duration":{"unit":"day","count":1}}', now, now]);
          await pool.query('INSERT INTO bz_usage_billing_heads VALUES(?,?,?)', ['user-account','grant',1]);
          await pool.query('INSERT INTO bz_usage_billing_periods VALUES(?,?,?,?,?)', ['grant',now,now+1000,10,2]);
          await pool.query('INSERT INTO bz_usage_billing_ledger(request_id,account_id,grant_id,period_start,reference_cost_usd,billed_usd,overage_usd,created_at) VALUES(?,?,?,?,?,?,?,?)',
            ['1'.repeat(64),'user-account','grant',now,2,2,0,now]);
        }
        const before = upgrade ? await snapshot(pool, originalTables) : undefined;
        const receipt = await migrateBailingHubCoreSchema(options);
        if (upgrade) {
          assert.deepEqual(receipt.appliedFiles, [added, '070_chat_entry_billing.sql', '071_organization_service_sessions.sql',
            '072_organization_model_keys.sql', '073_external_billing_accounts.sql', '074_external_account_credentials.sql',
            '075_account_operation_attribution.sql']);
          assert.deepEqual(await snapshot(pool, originalTables), before);
        } else assert.ok(receipt.appliedFiles.includes(added));
        assert.deepEqual(await snapshot(pool, newTables), [[], [], [], []]);
        assert.deepEqual((await migrateBailingHubCoreSchema(options)).appliedFiles, []);
      } finally {
        await pool.end();
        await root.query('DROP DATABASE ' + database);
      }
    }
  } finally { await root.end(); }
});
