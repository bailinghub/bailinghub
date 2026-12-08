import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { createPool } from 'mysql2/promise';
import { migrateBailingHubCoreSchema } from '../schema/core-schema-migrator';
import { ChatConfigRepository, ChatEntryChangedError } from './config-chat-repository';
import type { ConfigStoreContract } from './configstore';
import { ensureExternalAccount } from '../../modules/usage/external-account';
import { UsageRepository } from '../../modules/usage/repository';
import { handleAdminChatApiFor } from '../../routes/admin-chat';

test('070 migrates an existing entry, admin configuration round-trips, and stale writes cannot remove billing', {
  skip: process.env.BAILING_USAGE_TEST_MYSQL !== '1',
}, async () => {
  const fixture = { host: '127.0.0.1', port: 16307, user: 'root', password: '', connectionLimit: 4 };
  const root = createPool(fixture), database = 'chat_entry_policy_' + randomUUID().replaceAll('-', '');
  await root.query('CREATE DATABASE ' + database + ' CHARACTER SET utf8mb4 COLLATE utf8mb4_bin');
  const mysql = { ...fixture, database }, pool = createPool(mysql);
  const entries = new ChatConfigRepository(() => pool), usage = new UsageRepository(() => pool);
  let available = true;
  const config = { chatEntries: entries, usage, clients: { get: async (id: string) => ({ enabled: available && id !== 'disabled' }) }, targets: { list: async () => [] },
    routes: { get: async (id: string) => ({ target: id === 'remote' ? 'executor' : 'llm', enabled: available && id !== 'paused',
      memory: { summary_enabled: id === 'summary' }, knowledge: id === 'kb' ? { kb_ids: ['x'] } : undefined }) } } as unknown as ConfigStoreContract;
  const path = '/admin/api/chat-entries';
  const server = createServer(async (req, res) => {
    try { await handleAdminChatApiFor({ configStore: config, canManageBilling: req.headers['x-fixture-admin'] === '1' }, req.method!, req.url!, req, res); }
    catch { res.writeHead(500); res.end(); }
  });
  try {
    const options = { mysql, logger: { log() {}, warn() {} } };
    await migrateBailingHubCoreSchema(options);
    // Recreate the immediately preceding state inside this disposable database.
    await pool.query('ALTER TABLE bz_chat_entries DROP COLUMN billing');
    const migration = '070_chat_entry_billing.sql';
    await pool.query('DELETE FROM bz_schema_migrations WHERE filename=?', [migration]);
    const base = { entry_key: 'pub_historicalentry', name: 'Before migration', route_key: 'chat.llm', enabled: true,
      rate_limit_per_min: 20, allowed_origins: [] };
    await pool.query('INSERT INTO bz_chat_entries(entry_key,name,route_key,enabled,rate_limit_per_min,allowed_origins,created_at,updated_at) VALUES(?,?,?,1,20,?,NOW(),NOW())',
      [base.entry_key, base.name, base.route_key, '[]']);
    assert.deepEqual((await migrateBailingHubCoreSchema(options)).appliedFiles, [migration]);
    assert.deepEqual((await migrateBailingHubCoreSchema(options)).appliedFiles, []);
    assert.equal((await entries.get(base.entry_key))?.billing, undefined);
    await pool.query('INSERT INTO bz_usage_accounts VALUES(?,?,?,?,?,?,?)', ['a1','organization','fixture','active',1,1,1]);
    await pool.query('INSERT INTO bz_usage_accounts VALUES(?,?,?,?,?,?,?)', ['a2','organization','fixture','active',1,1,1]);
    await pool.query('INSERT INTO bz_usage_services VALUES(?,?,?,?,?)', ['text','fixture','active',1,JSON.stringify({pricing:{kind:'chat'}})]);
    await pool.query('INSERT INTO bz_usage_issuers VALUES(?,?,?,?,?,?,?,?,?,?)', ['issuer','fixture','0'.repeat(64),'active','["identity:exchange"]','["login"]','["a1"]',1,1,1]);
    server.listen(0, '127.0.0.1'); await once(server, 'listening');
    const url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + path;
    const post = (body: unknown, authorized = true) => fetch(url, { method: 'POST', headers: {
      'content-type': 'application/json', 'x-fixture-admin': authorized ? '1' : '0',
    }, body: JSON.stringify(body) });
    const basic = { ...base, ticket_client: 'app' };
    const billing = { mode: 'usage_plan', account_kind: 'organization', issuer_id: 'issuer', service_id: 'text',
      organization_bindings: [{ organization_id: 'Unit/A', account_id: 'a1' }] };
    assert.equal((await post({ ...basic, billing }, false)).status, 403);
    for (const route_key of ['remote', 'paused', 'summary', 'kb']) {
      assert.equal((await post({ ...basic, billing, route_key })).status, 400, route_key);
    }
    assert.equal((await post({ ...basic, billing, ticket_client: 'disabled' })).status, 400);
    assert.equal((await post({ ...basic, billing: { ...billing, service_id: 'missing' } })).status, 400);
    assert.equal((await post({ ...basic, billing: { ...billing, organization_bindings: [{ organization_id: 'Unit/A', account_id: 'a2' }] } })).status, 400);
    assert.equal((await post({ ...basic, billing })).status, 200);
    const first = (await entries.get(base.entry_key))!;
    assert.deepEqual(first.billing, billing);
    assert.deepEqual((await (await fetch(url)).json() as typeof first[])[0]?.billing, billing);
    assert.equal((await post({ ...basic, name: 'legacy editor' })).status, 200);
    assert.deepEqual((await entries.get(base.entry_key))?.billing, billing);
    assert.equal((await post({ ...basic, billing: null }, false)).status, 403);
    assert.equal((await fetch(url + '/' + base.entry_key, { method: 'DELETE' })).status, 403);
    available = false;
    assert.equal((await post({ ...basic, billing, enabled: false })).status, 200);
    assert.equal((await post({ ...basic, billing, enabled: true })).status, 400);
    available = true;
    await assert.rejects(entries.upsert(base, {}), ChatEntryChangedError);
    await assert.rejects(entries.delete(base.entry_key, {}), ChatEntryChangedError);
    assert.equal((await post({ ...basic, billing: null })).status, 200);
    assert.equal((await entries.get(base.entry_key))?.billing, undefined);
    assert.equal((await post({ ...base, entry_key: undefined }, false)).status, 200);

    const current = { mode: 'account_plan', issuer_id: 'issuer', service_id: 'text' };
    const fixed = { ...current, account_id: 'A/0001' };
    assert.equal((await post({ ...basic, billing: current })).status, 400); // source lacks accounts:use
    await pool.query('UPDATE bz_usage_issuers SET permissions_json=? WHERE id=?', ['["accounts:use"]','issuer']);
    assert.equal((await post({ ...basic, billing: current })).status, 400); // source lacks this service
    await pool.query('UPDATE bz_usage_issuers SET service_ids_json=? WHERE id=?', ['["text"]','issuer']);
    assert.equal((await post({ ...basic, billing: current })).status, 200);
    assert.deepEqual((await entries.get(base.entry_key))?.billing, current);
    await usage.withTransaction(c => ensureExternalAccount(c, 'other-source', fixed.account_id));
    assert.equal((await post({ ...basic, billing: fixed })).status, 400);
    await usage.withTransaction(c => ensureExternalAccount(c, current.issuer_id, fixed.account_id));
    assert.equal((await post({ ...basic, billing: fixed })).status, 200);
    assert.deepEqual((await entries.get(base.entry_key))?.billing, fixed);

  } finally {
    if (server.listening) { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
    await pool.end();
    try { await root.query('DROP DATABASE ' + database); } finally { await root.end(); }
  }
});
