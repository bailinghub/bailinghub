import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import type { RowDataPacket } from 'mysql2/promise';
import { authenticateExternalChatTicket, validateExternalAccountActor } from './external-account-access';
import { ensureExternalAccount } from './external-account';
import { createUsageTestHarness } from './test-harness';

test('account credential issuance, private result audience, source scope and revocation', {
  skip: process.env.BAILING_USAGE_TEST_MYSQL !== '1', timeout: 90_000,
}, async t => {
  const h = await createUsageTestHarness({ issuerPermissions: ['accounts:use', 'accounts:keys'] });
  const issuer = 'synthetic-product', ref = '付款🔷-opaque', service = h.service.id;
  const tickets = '/usage/v2/model-tickets', keys = '/usage/v2/model-keys';
  let issuerSecret = h.issuerToken;
  const send = (path: string, body: Record<string, unknown>) => h.request(path, issuerSecret, 'POST', body);
  async function issue(path: string, fields: Record<string, unknown> = {}) {
    const result = await send(path, { account_id: ref, request_key: randomUUID(), ...fields });
    assert.equal(result.status, 200, result.body.error);
    return result.body;
  }
  try {
    const input = { account_id: ref, request_key: randomUUID(), actor_ref: 'opaque-audience' };
    const missing = await send(tickets, input);
    assert.equal(missing.status, 403);
    const internal = await h.repository.withTransaction(c => ensureExternalAccount(c, issuer, ref));
    await t.test('an opaque billing account stays outside the v1 issuer and member account paths', async () => {
      const legacy = await h.identity.createIssuer({ id: 'legacy-source', label: 'Legacy', permissions: ['usage:read','identity:exchange'], service_ids: [service] });
      const legacyCredential = legacy.credential!;
      // Even an imported legacy policy listing the opaque internal id cannot convert it to a v1 account.
      await h.pool.execute('UPDATE bz_usage_issuers SET account_ids_json=? WHERE id=?', [JSON.stringify([internal]), legacy.issuer.id]);
      const summary = await h.request('/usage/v1/external/billing/accounts/' + internal + '/summary', legacyCredential);
      assert.equal(summary.status, 403);
      const exchange = await h.request('/usage/v1/sessions/exchange', legacyCredential, 'POST',
        { request_key: randomUUID(), tenant: '', subject: 'example', service_id: service, account_id: internal });
      assert.equal(exchange.status, 403);
    });
    await t.test('issuing a model credential never creates end-user identities or membership rows', async () => {
      const [one, two] = await Promise.all([send(tickets, input), send(tickets, input)]);
      assert.equal(one.status, 200, one.body.error);
      assert.equal(two.status, 200, two.body.error);
      assert.ok(one.body.credential === two.body.credential && one.body.id === two.body.id);
      assert.equal(one.body.account_id, ref);
      assert.equal(one.body.account_id === internal, false);
      assert.equal(one.body.issuer_id, issuer);
      assert.equal(one.body.actor_ref, input.actor_ref);
      assert.equal(one.body.expires_at - one.body.created_at, 15 * 60_000);
      const metadata = await h.request(tickets + '/' + one.body.id, issuerSecret);
      assert.equal(metadata.status, 200);
      assert.equal('credential' in metadata.body, false);
      assert.equal('token_hash' in metadata.body, false);
      assert.equal(metadata.body.state, 'active');
      const conflict = await send(tickets, { ...input, actor_ref: 'different' });
      assert.equal(conflict.status, 409);
      const [[counts]] = await h.pool.query<RowDataPacket[]>('SELECT (SELECT COUNT(*) FROM bz_usage_users) AS people,(SELECT COUNT(*) FROM bz_usage_members) AS members,(SELECT COUNT(*) FROM bz_usage_account_credentials) AS issued');
      assert.equal(Number(counts!.people), 0);
      assert.equal(Number(counts!.members), 0);
      assert.equal(Number(counts!.issued), 1);
    });

    await t.test('trusted actor tickets recover one result audience; anonymous credentials and independent keys have private audiences', async () => {
      const named = await issue(tickets, { actor_ref: 'one' });
      const second = await issue(tickets, { actor_ref: 'one', service_id: service });
      const different = await issue(tickets, { actor_ref: 'two' });
      const anonA = await issue(tickets), anonB = await issue(tickets);
      const keyA = await issue(keys, { actor_ref: 'one' }), keyB = await issue(keys, { actor_ref: 'one' });
      const actors = await Promise.all([named, second, different, anonA, anonB, keyA, keyB].map(row => h.identity.authenticateModel(row.credential)));
      assert.equal(actors[0]!.principalId, actors[1]!.principalId);
      assert.equal(new Set(actors.map(v => v.principalId)).size, 6);
      for (const actor of actors) {
        assert.equal(actor.actorType, 'account_credential');
        assert.equal(actor.accountId, internal);
        assert.equal(actor.externalAccountId, ref);
        assert.deepEqual(actor.allowedServiceIds, [service]);
      }
      const fromEntry = await authenticateExternalChatTicket(h.repository, second.id, issuer, ref, 'one', service);
      assert.equal(fromEntry.principalId, actors[1]!.principalId);
      await assert.rejects(authenticateExternalChatTicket(h.repository, second.id, issuer, ref, 'two', service), { code: 'CHAT_BILLING_SCOPE_MISMATCH' });
      await assert.rejects(authenticateExternalChatTicket(h.repository, keyA.id, issuer, ref, 'one', service), { code: 'CHAT_BILLING_SCOPE_MISMATCH' });
      await assert.rejects(authenticateExternalChatTicket(h.repository, second.id, issuer, ref, 'one', 'other-model'), { code: 'CHAT_BILLING_SCOPE_MISMATCH' });
      const outOfScope = await send(tickets, { account_id: ref, request_key: randomUUID(), service_id: 'other-model' });
      assert.equal(outOfScope.status, 403);
      await assert.rejects(h.repository.withTransaction(c => validateExternalAccountActor(c, actors[0]!, 'other-model')), { code: 'USAGE_FORBIDDEN' });
    });

    await t.test('rotating a model key preserves its result audience and invalidates the old dispatch authority', async () => {
      const original = await issue(keys, { actor_ref: 'shared-terminal' });
      const before = await h.identity.authenticateModel(original.credential);
      const spec = { expected_revision: original.revision, request_key: randomUUID() };
      const path = keys + '/' + original.id + '/rotate';
      const [first, replay] = await Promise.all([send(path, spec), send(path, spec)]);
      assert.equal(first.status, 200, first.body.error);
      assert.equal(replay.status, 200, replay.body.error);
      assert.equal(first.body.id, original.id);
      assert.equal(first.body.expires_at, original.expires_at);
      assert.equal(first.body.revision, original.revision + 1);
      assert.ok(first.body.credential !== original.credential && first.body.credential === replay.body.credential);
      const after = await h.identity.authenticateModel(first.body.credential);
      assert.equal(before.principalId, after.principalId);
      await assert.rejects(h.identity.authenticateModel(original.credential), { code: 'USAGE_IDENTITY_REQUIRED' });
      await assert.rejects(h.repository.withTransaction(c => validateExternalAccountActor(c, before, service)), { code: 'USAGE_IDENTITY_EXPIRED' });
      await h.repository.withTransaction(c => validateExternalAccountActor(c, after, service));
      const conflict = await send(path, { ...spec, expires_at: original.expires_at + 1 });
      assert.equal(conflict.status, 409);
      assert.equal(conflict.body.error, 'USAGE_IDEMPOTENCY_CONFLICT');
    });
    await t.test('revocation, expiry and issuer rotation are checked again on previously authenticated actors', async () => {
      const request = { actor_ref: 'revoke-device', request_key: randomUUID() };
      const key = await issue(keys, request);
      const actor = await h.identity.authenticateModel(key.credential);
      const foreign = await h.identity.createIssuer({ id: 'another-source', label: 'Another', permissions: ['accounts:keys'], service_ids: [service] });
      const hidden = await h.request(keys + '/' + key.id, foreign.credential!, 'DELETE');
      assert.equal(hidden.status, 404);
      for (let i = 0; i < 2; i++) {
        const gone = await h.request(keys + '/' + key.id, issuerSecret, 'DELETE');
        assert.equal(gone.status, 200);
        assert.equal(gone.body.state, 'revoked');
        assert.equal('credential' in gone.body, false);
      }
      const denied = await send(keys, { account_id: ref, ...request });
      assert.equal(denied.status, 401);
      await assert.rejects(h.repository.withTransaction(c => validateExternalAccountActor(c, actor, service)), { code: 'USAGE_IDENTITY_EXPIRED' });
      const ticket = await issue(tickets), stale = await h.identity.authenticateModel(ticket.credential);
      await h.pool.execute('UPDATE bz_usage_account_credentials SET expires_at=? WHERE id=?', [Date.now()-1, ticket.id]);
      await assert.rejects(h.repository.withTransaction(c => validateExternalAccountActor(c, stale)), { code: 'USAGE_IDENTITY_EXPIRED' });
      const preRotation = await issue(tickets), before = await h.identity.authenticateModel(preRotation.credential);
      const source = await h.identity.getIssuer(issuer);
      issuerSecret = (await h.identity.controlIssuer(issuer, source!.revision, 'active', true)).credential!;
      await assert.rejects(h.repository.withTransaction(c => validateExternalAccountActor(c, before, service)), { code: 'USAGE_IDENTITY_EXPIRED' });
      assert.equal((await h.request(tickets + '/' + preRotation.id, issuerSecret)).body.state, 'invalidated');
      await issue(tickets);
    });
  } finally { await h.close(); }
});
