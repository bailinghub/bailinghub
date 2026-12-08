import test from 'node:test';
import assert from 'node:assert/strict';
import type { RowDataPacket } from 'mysql2/promise';
import { createUsageTestHarness } from './test-harness';
import { getUsageIdentity } from './identity';
import { organizationPrincipalId, setOrganizationGrant } from './organization-identity';
import { setBillingPolicy } from './billing-policy-admin';
import { UsageRepository } from './repository';

const enabled = process.env.BAILING_USAGE_TEST_MYSQL === '1';
test('organization sessions use explicit account grants, survive process restart and enforce revocations without creating a human', { skip: !enabled }, async () => {
  const h = await createUsageTestHarness();
  const account = 'org-system-test', other = 'other-org', issuer = 'service-source', service = 'exchange-service';
  const admin = 'synthetic-admin';
  try {
    for (const id of [account, other]) await h.pool.query('INSERT INTO bz_usage_accounts VALUES(?,?,?,?,?,?,?)',
      [id,'organization','Synthetic organization','active',1,1,1]);
    const created = await h.identity.createIssuer({ id: issuer, label: 'Synthetic source', permissions: ['organization:exchange'],
      account_ids: [account,other], service_ids: [service] });
    const token = created.credential!, input = { account_id: account, service_id: service, request_key: 'one-session' };
    const grantPath = '/admin/api/usage/issuers/' + issuer + '/organization-service-grants/' + account + '/' + service;
    const grant = (key: string, revision: number, active: boolean) => setOrganizationGrant(h.repository, issuer, account, service,
      { request_key: key, expected_revision: revision, enabled: active }, admin);
    assert.equal(await h.identity.organizationServiceReady(), true);
    const fetched = await h.request(grantPath, admin); assert.equal(fetched.body.revision, 0);
    const noRole = await h.request(grantPath, 'synthetic-read', 'PUT', { request_key:'x', expected_revision:0, enabled:true });
    assert.equal(noRole.status, 403);
    await assert.rejects(h.identity.exchangeOrganization(token, input), { code: 'USAGE_ACCOUNT_FORBIDDEN' });
    const put = { request_key: 'enable', expected_revision: 0, enabled: true };
    assert.equal((await h.request(grantPath, admin, 'PUT', put)).body.revision, 1);
    assert.equal((await h.request(grantPath, admin, 'PUT', put)).body.revision, 1);
    await assert.rejects(grant('other-key', 0, true), { code: 'USAGE_REVISION_CONFLICT' });
    await assert.rejects(h.identity.exchangeOrganization(token, { ...input, subject: 'employee' }), { code: 'USAGE_INVALID_INPUT' });
    await assert.rejects(h.identity.exchangeOrganization(h.issuerToken, input), { code: 'USAGE_FORBIDDEN' });
    const [first, replay] = await Promise.all([h.identity.exchangeOrganization(token, input), h.identity.exchangeOrganization(token, input)]);
    assert.deepEqual(first, replay); assert.match(first.credential, /^bhu_o_[A-Za-z0-9_-]{43}$/);
    assert.equal(first.session.userId, null); assert.equal(first.session.actorType, 'organization_service');
    assert.equal(first.session.principalId, organizationPrincipalId(issuer, account));
    assert(first.session.expiresAt <= Date.now() + 300_000);
    await setOrganizationGrant(h.repository,issuer,other,service,{request_key:'other-scope',expected_revision:0,enabled:true},admin);
    await assert.rejects(h.identity.exchangeOrganization(token,{ ...input, account_id:other }), { code:'USAGE_IDEMPOTENCY_CONFLICT' });
    const restarted = getUsageIdentity(new UsageRepository(() => h.pool));
    assert.equal((await restarted.authenticateModel(first.credential)).principalId, first.session.principalId);
    await assert.rejects(restarted.authenticate(first.credential), { code: 'USAGE_IDENTITY_REQUIRED' });
    await assert.rejects(restarted.authenticateChatSession(first.session.sessionId, issuer, first.session.principalId!, account, 'organization'), { code: 'CHAT_BILLING_SCOPE_MISMATCH' });
    const second = await h.identity.exchangeOrganization(token, { ...input, request_key: 'second' });
    assert.notEqual(second.credential, first.credential); assert.equal(second.session.principalId, first.session.principalId);
    const revoke = { session_id: first.session.sessionId, account_id: account, service_id: service };
    await assert.rejects(h.identity.revokeOrganizationSession(token, { ...revoke, account_id: other }), { code: 'USAGE_SESSION_NOT_FOUND' });
    await h.identity.revokeOrganizationSession(token,revoke);
    await h.identity.revokeOrganizationSession(token,revoke);
    await assert.rejects(restarted.authenticateModel(first.credential), { code: 'USAGE_IDENTITY_EXPIRED' });
    await assert.rejects(restarted.exchangeOrganization(token, input), { code: 'USAGE_IDENTITY_EXPIRED' });
    await grant('disable',1,false);
    await assert.rejects(restarted.authenticateModel(second.credential), { code: 'USAGE_ACCOUNT_FORBIDDEN' });
    await grant('restore',2,true);
    await assert.rejects(restarted.authenticateModel(second.credential), { code: 'USAGE_IDENTITY_EXPIRED' });
    const third = await restarted.exchangeOrganization(token,{ ...input, request_key:'third' });
    await h.repository.setAccountState({ requestId:'suspend',accountId:account,expectedRevision:1,state:'suspended',actor:admin });
    await assert.rejects(restarted.authenticateModel(third.credential), { code:'USAGE_ACCOUNT_SUSPENDED' });
    await h.repository.setAccountState({ requestId:'resume',accountId:account,expectedRevision:2,state:'active',actor:admin });
    await assert.rejects(restarted.authenticateModel(third.credential), { code:'USAGE_IDENTITY_EXPIRED' });
    const fresh = await restarted.exchangeOrganization(token,{ ...input, request_key:'fourth' });
    await setBillingPolicy(h.repository, issuer, { request_key:'remove-account',expected_revision:0,permissions:['organization:exchange'],
      account_ids:[other],service_ids:[service],plan_ids:[] }, admin);
    await assert.rejects(restarted.authenticateModel(fresh.credential), { code:'USAGE_ACCOUNT_FORBIDDEN' });
    await setBillingPolicy(h.repository, issuer, { request_key:'restore-account',expected_revision:1,permissions:['organization:exchange'],
      account_ids:[account,other],service_ids:[service],plan_ids:[] }, admin);
    await assert.rejects(restarted.authenticateModel(fresh.credential), { code:'USAGE_IDENTITY_EXPIRED' });
    const expire = await restarted.exchangeOrganization(token,{ ...input, request_key:'expired' });
    await h.pool.query('UPDATE bz_usage_organization_sessions SET expires_at=0 WHERE id=?',[expire.session.sessionId]);
    await assert.rejects(restarted.authenticateModel(expire.credential), { code:'USAGE_IDENTITY_EXPIRED' });
    const history = await h.request('/admin/api/usage/issuers/' + issuer + '/deletion-preview', 'synthetic-admin');
    assert(history.body.blockers.some((b: {code: string}) => b.code === 'ISSUER_ORGANIZATION_MODEL_HISTORY'));
    const [counts] = await h.pool.query<RowDataPacket[]>("SELECT (SELECT COUNT(*) FROM bz_usage_users) AS users,(SELECT COUNT(*) FROM bz_usage_accounts WHERE kind='personal') AS personal,(SELECT COUNT(*) FROM bz_usage_members) AS memberships,(SELECT COUNT(*) FROM bz_usage_sessions) AS employees");
    assert.deepEqual({ ...counts[0] }, { users:0,personal:0,memberships:0,employees:0 });
  } finally { await h.close(); }
});

test('direct-key-only grants stay independent of employee and exchange permissions and participate in resource deletion', { skip: !enabled }, async () => {
  const h = await createUsageTestHarness();
  try {
    const account = 'org-catalog-bind', issuer = 'direct-only', service = h.service.id;
    await h.pool.query('INSERT INTO bz_usage_accounts VALUES(?,?,?,?,?,?,?)', [account,'organization','Fixture','active',1,1,1]);
    const created = await h.identity.createIssuer({ id:issuer,label:'Fixture',permissions:[],account_ids:[account],service_ids:[service] });
    const grant = (key: string, revision: number, enabled: boolean) => setOrganizationGrant(h.repository, issuer, account, service,
      { request_key:key, expected_revision:revision, enabled }, 'admin');
    await grant('enable',0,true);
    await assert.rejects(h.identity.exchangeOrganization(created.credential!,{request_key:'denied',account_id:account,service_id:service}), { code:'USAGE_FORBIDDEN' });
    const preview = (kind: string, id: string) => h.request('/admin/api/usage/' + kind + '/' + id + '/deletion-preview','synthetic-admin');
    assert((await preview('issuers',issuer)).body.blockers.some((b: {code: string}) => b.code === 'ISSUER_ORGANIZATION_SERVICE_ACCESS'));
    assert((await preview('accounts',account)).body.blockers.some((b: {code: string}) => b.code === 'ACCOUNT_ORGANIZATION_SERVICE_ACCESS'));
    assert.equal((await h.repository.serviceReferences(service)).deletable,false);
    const remove = () => h.repository.deleteService({id:service,expectedRevision:1,requestId:'remove',actor:'admin'});
    await assert.rejects(remove(), {code:'USAGE_RESOURCE_IN_USE'});
    await grant('disable',1,false);
    assert.equal((await h.repository.serviceReferences(service)).deletable,true);
    assert.equal((await remove()).deleted,true);
    await assert.rejects(grant('revive',2,true), {code:'USAGE_SERVICE_NOT_FOUND'});
    // The old employee path and deletion preview remain usable before a deployment
    // installs 071. Removing fixture tables never touches a real or configured DB.
    await h.pool.query('DROP TABLE bz_usage_organization_model_keys');
    assert.equal(await h.identity.organizationServiceReady(), true);
    await h.pool.query('DROP TABLE bz_usage_organization_sessions,bz_usage_organization_service_grants');
    assert.equal(await h.identity.organizationServiceReady(), false);
    assert.equal((await preview('issuers',issuer)).body.can_delete, true);
    assert.equal((await h.request('/admin/api/usage/issuers/' + issuer + '/organization-service-grants/' + account + '/' + service,'synthetic-admin')).status, 503);
  } finally { await h.close(); }
});
