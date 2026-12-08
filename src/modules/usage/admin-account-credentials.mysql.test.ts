import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import type { RowDataPacket } from 'mysql2/promise';
import { ensureExternalAccount } from './external-account';
import { createUsageTestHarness } from './test-harness';

test('console can inspect and revoke a business account credential without the source secret', {
  skip: process.env.BAILING_USAGE_TEST_MYSQL !== '1', timeout: 90_000,
}, async t => {
  const h = await createUsageTestHarness({ issuerPermissions: ['accounts:keys', 'accounts:use'] });
  const admin = 'synthetic-admin', auditor = 'synthetic-auditor', issuer = 'synthetic-product';
  const ref = 'opaque/🔷', otherRef = 'opaque/other', operator = 'opaque-actor';
  try {
    const createAccount = (value: string) => h.repository.withTransaction(c => ensureExternalAccount(c, issuer, value));
    const [accountId, otherId] = await Promise.all([createAccount(ref), createAccount(otherRef)]);
    const path = (id: string) => '/admin/api/usage/accounts/' + id + '/model-credentials';
    const list = path(accountId), otherList = path(otherId);
    const issue = async (kind: 'keys' | 'tickets', account = ref) => {
      const response = await h.request('/usage/v2/model-' + kind, h.issuerToken, 'POST', {
        account_id: account, service_id: h.service.id, actor_ref: operator, request_key: randomUUID(),
      });
      assert.equal(response.status, 200, response.body.error);
      return response.body;
    };
    const key = await issue('keys'), ticket = await issue('tickets'), other = await issue('keys', otherRef);

    await t.test('cursor and credential type stay within a single account; metadata is allowlisted', async () => {
      assert.equal((await h.request(list, auditor)).status, 403);
      assert.equal((await h.request(path(randomUUID()), admin)).status, 404);
      const page = await h.request(list + '?limit=1', admin);
      assert.equal(page.status, 200, page.body.error);
      assert.equal(page.body.items.length, 1);
      assert.equal(page.body.nextCursor, page.body.items[0].id);
      const next = await h.request(list + '?limit=1&cursor=' + page.body.nextCursor, admin);
      assert.equal(next.status, 200, next.body.error);
      assert.equal(next.body.nextCursor, null);
      assert.deepEqual([page.body.items[0].id, next.body.items[0].id].sort(), [key.id, ticket.id].sort());
      const keys = await h.request(list + '?kind=key', admin);
      assert.deepEqual(keys.body.items, [{
        id: key.id, kind: 'key', issuer_id: issuer, account_id: ref, actor_ref: operator, service_id: h.service.id,
        state: 'active', revision: key.revision, created_at: key.created_at, expires_at: key.expires_at,
      }]);
      assert.equal((await h.request(list + '?cursor=' + other.id, admin)).status, 400);
      assert.equal((await h.request(list + '?kind=key&cursor=' + ticket.id, admin)).status, 400);
      assert.equal((await h.request(list + '?kind=unknown', admin)).status, 400);
      assert.equal((await h.request(list + '?limit=0', admin)).status, 400);
    });

    await t.test('account scoped revoke is permission checked, revision checked, atomic, and auditable', async () => {
      const body = { request_key: randomUUID(), expected_revision: key.revision };
      const revoke = list + '/' + key.id + '/revoke';
      assert.equal((await h.request(revoke, auditor, 'POST', body)).status, 403);
      assert.equal((await h.request(otherList + '/' + key.id + '/revoke', admin, 'POST', body)).status, 404);
      assert.equal((await h.request(revoke, admin, 'POST', { ...body, expected_revision: key.revision + 1 })).status, 409);
      const [first, replay] = await Promise.all([h.request(revoke, admin, 'POST', body), h.request(revoke, admin, 'POST', body)]);
      assert.equal(first.status, 200, first.body.error);
      assert.equal(replay.status, 200, replay.body.error);
      assert.deepEqual(first.body, replay.body);
      assert.equal(first.body.revision, key.revision + 1);
      assert.equal(first.body.state, 'revoked');
      assert.equal((await h.request(list + '/' + ticket.id + '/revoke', admin, 'POST', body)).status, 409);
      assert.equal((await h.request(revoke, admin, 'POST', { ...body, request_key: randomUUID() })).status, 409);
      const [audit] = await h.pool.query<RowDataPacket[]>(
        "SELECT result_json FROM bz_usage_changes WHERE JSON_UNQUOTE(JSON_EXTRACT(result_json,'$.operation'))='revoke_account_credential'");
      assert.equal(audit.length, 1);
      const record = typeof audit[0]!.result_json === 'string' ? JSON.parse(audit[0]!.result_json) : audit[0]!.result_json;
      assert.deepEqual(record, { operation: 'revoke_account_credential', administrator: 'admin-token', account_id: accountId,
        previous_revision: key.revision, credential: first.body });
      await assert.rejects(h.identity.authenticateModel(key.credential), { code: 'USAGE_IDENTITY_EXPIRED' });
      assert.equal((await h.identity.authenticateModel(other.credential)).accountId, otherId);
    });

    await t.test('current account and source scope are reflected in the list', async () => {
      const status = async (url: string) => (await h.request(url, admin)).body.items[0].state;
      await h.pool.execute("UPDATE bz_usage_accounts SET state='suspended' WHERE id=?", [otherId]);
      assert.equal(await status(otherList), 'invalidated');
      assert.equal(await status(list + '?kind=ticket'), 'active');
      await h.pool.execute("UPDATE bz_usage_accounts SET state='active' WHERE id=?", [otherId]);
      await h.pool.execute("UPDATE bz_usage_issuers SET permissions_json=? WHERE id=?", [JSON.stringify(['accounts:use']), issuer]);
      assert.equal(await status(otherList), 'invalidated');
      assert.equal(await status(list + '?kind=ticket'), 'active');
      await h.pool.execute("UPDATE bz_usage_issuers SET permissions_json=?,service_ids_json='[]' WHERE id=?",
        [JSON.stringify(['accounts:keys', 'accounts:use']), issuer]);
      assert.equal(await status(list + '?kind=ticket'), 'invalidated');
      await h.pool.execute("UPDATE bz_usage_issuers SET service_ids_json=? WHERE id=?", [JSON.stringify([h.service.id]), issuer]);
      assert.equal(await status(otherList), 'active');
    });

    await t.test('expired tickets and source-invalidated keys can still be revoked', async () => {
      await h.pool.execute('UPDATE bz_usage_account_credentials SET expires_at=created_at-1 WHERE id=?', [ticket.id]);
      assert.equal((await h.request(list + '?kind=ticket', admin)).body.items[0].state, 'expired');
      const source = await h.identity.getIssuer(issuer);
      await h.identity.controlIssuer(issuer, source!.revision, 'active', true);
      assert.equal((await h.request(otherList, admin)).body.items[0].state, 'invalidated');
      for (const [url, row] of [[list, ticket], [otherList, other]] as const) {
        const revoked = await h.request(url + '/' + row.id + '/revoke', admin, 'POST',
          { request_key: randomUUID(), expected_revision: row.revision });
        assert.equal(revoked.status, 200, revoked.body.error);
        assert.equal(revoked.body.state, 'revoked');
      }
    });
  } finally { await h.close(); }
});
