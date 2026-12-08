import assert from 'node:assert/strict';
import test from 'node:test';
import type { RowDataPacket } from 'mysql2/promise';
import { setTimeout as delay } from 'node:timers/promises';
import { createUsageTestHarness } from './test-harness';
import type { UsageIssuerPermission } from './identity';

const enabled = process.env.BAILING_USAGE_TEST_MYSQL === '1';
const model = '/usage/v2/model';
const permissions: UsageIssuerPermission[] = ['accounts:grant', 'accounts:use', 'accounts:keys', 'usage:read'];

test('v2 payer, private result, dispatch and settlement scopes through public HTTP', { skip: !enabled, timeout: 60_000 }, async t => {
  const h = await createUsageTestHarness({ issuerPermissions: permissions });
  try {
    const planId = 'fixture-plan';
    // Each synthetic provider call costs 25. Two concurrently admitted calls may finish above this soft allowance.
    await h.tokens.putPlan({ id: planId, label: 'Fixture', expected_revision: 0, config: {
      mode: 'credits', priceUsd: 40, multiplier: 1, duration: {unit:'month',count:1}, serviceIds:[h.service.id],
    } });
    async function configure(issuerId: string) {
      const policy = await h.request('/admin/api/usage/issuers/' + issuerId + '/billing-policy', 'synthetic-admin', 'PUT', {
        request_key: 'policy', expected_revision: 0, permissions, service_ids: [h.service.id], account_ids: [], plan_ids: [planId],
      });
      assert.equal(policy.status, 200, JSON.stringify(policy.body));
    }
    const account = '共享:037';
    async function grant(issuer: string) {
      const result = await h.request('/usage/v2/billing/grants', issuer, 'POST', {account_id:account, request_key:'grant',plan_id:planId});
      assert.equal(result.status, 200, JSON.stringify(result.body));
      assert.equal(result.body.outcome, 'granted');
      return result.body.grant.id as string;
    }
    async function issue(issuer: string, kind: 'keys'|'tickets', requestKey: string, actorRef?: string) {
      const result = await h.request('/usage/v2/model-' + kind, issuer, 'POST', { account_id:account, request_key:requestKey,
        ...(actorRef ? {actor_ref:actorRef} : {}) });
      assert.equal(result.status, 200, JSON.stringify({error:result.body.error}));
      assert.equal(typeof result.body.credential, 'string');
      return {token: result.body.credential as string, id:result.body.id as string};
    }
    await configure('synthetic-product');
    const originalGrantId = await grant(h.issuerToken);
    const alice = await issue(h.issuerToken, 'tickets', 'first', 'actor-1');
    const bob = await issue(h.issuerToken, 'tickets', 'second', 'actor-2');
    const device = await issue(h.issuerToken, 'keys', 'device');
    const input = (id: string) => ({operation_id:id, service_id:h.service.id, messages:[{role:'user',content:'Synthetic text'}]});
    const submit = (token: string, id: string) => h.request(model+'/requests', token, 'POST', input(id));
    const lookup = (token: string, id: string) => h.request(model+'/requests/'+id, token);
    const ledger = async (grantId: string) => (await h.pool.query<RowDataPacket[]>(
      'SELECT COUNT(*) AS entries,COALESCE(SUM(billed_usd),0) AS billed,COALESCE(SUM(overage_usd),0) AS overage FROM bz_usage_billing_ledger WHERE grant_id=?', [grantId]
    ))[0][0]!;

    await t.test('ticket and key list plan models; credential metadata never becomes a person', async () => {
      for (const credential of [alice, bob, device]) {
        const result = await h.request(model+'/models', credential.token);
        assert.equal(result.status, 200, JSON.stringify(result.body));
        assert.equal(result.body.actor_type,'account_credential');
        assert.equal(result.body.account_id,account);
        assert.equal(result.body.user_id,null);
        assert.deepEqual(result.body.items.map((s:{service_id:string})=>s.service_id), [h.service.id]);
      }
      const tools = await h.request(model+'/tools', device.token);
      assert.equal(tools.status, 200);
      assert.deepEqual(tools.body.items, []);
      assert.equal((await h.request('/usage/v1/model/models',device.token)).status,401);
      assert.equal((await h.request(model+'/requests',alice.token,'POST',{
        operation_id:'missing-service',messages:[{role:'user',content:'Synthetic text'}],
      })).status,400);
      assert.equal(h.state.calls,0);
    });

    await t.test('revoking a ticket between admission and dispatch fences the request before the provider', async () => {
      const disposable = await issue(h.issuerToken, 'tickets', 'disposable', 'temporary-actor');
      const originalDispatch = h.tokens.commitDispatch.bind(h.tokens);
      h.tokens.commitDispatch = async (id, actor) => {
        const revoked = await h.request('/usage/v2/model-tickets/' + disposable.id, h.issuerToken, 'DELETE');
        assert.equal(revoked.status, 200);
        return originalDispatch(id, actor);
      };
      try {
        const denied = await submit(disposable.token, 'revoked-before-dispatch');
        assert.equal(denied.status, 401, JSON.stringify(denied.body));
      } finally {
        h.tokens.commitDispatch = originalDispatch;
      }
      assert.equal(h.state.calls, 0);
      const [stored] = await h.pool.query<RowDataPacket[]>(
        'SELECT state, fence, user_id, actor_ref, result_owner_id FROM bz_usage_billing_requests WHERE operation_id=?',
        ['revoked-before-dispatch']);
      assert.equal(stored.length, 1);
      assert.equal(stored[0]!.fence, null);
      assert.equal(stored[0]!.state, 'cancelled');
      assert.equal(stored[0]!.user_id, null);
      assert.equal(stored[0]!.actor_ref, 'temporary-actor');
      assert.match(stored[0]!.result_owner_id, /^[0-9a-f]{64}$/);
      assert.equal(Number((await ledger(originalGrantId)).entries), 0);
    });

    await t.test('shared payer with private results; frozen dispatch survives key revocation; actual overage stops subsequent work', async () => {
      // Hold the SSE response until the other operation has consumed its 25-unit allowance.
      h.state.mode='stream';
      const streaming=fetch(h.baseUrl+model+'/requests/stream',{method:'POST',
        headers:{authorization:'Bearer '+device.token,'content-type':'application/json'},body:JSON.stringify(input('device-op'))});
      for(let attempt=0; !h.state.release && attempt<200; attempt++) await delay(10);
      assert.ok(h.state.release,'provider received the stream');
      const release=h.state.release!;
      try {
        h.state.mode='ok';
        const result=await submit(alice.token,'alice-op');
        assert.equal(result.status,200,JSON.stringify(result.body));
        assert.equal(result.body.account_id,account);
        assert.equal(result.body.actor_ref,'actor-1');
        assert.equal(result.body.user_id,null);
        const renewed=await issue(h.issuerToken,'tickets','renew','actor-1');
        assert.deepEqual((await lookup(renewed.token,'alice-op')).body.response,result.body.response);
        assert.deepEqual((await submit(renewed.token,'alice-op')).body.response,result.body.response);
        assert.equal((await h.request(model+'/requests',renewed.token,'POST',{
          ...input('alice-op'),messages:[{role:'user',content:'changed'}],
        })).status,409);
        for (const token of [bob.token,device.token]) {
          const other=await lookup(token,'alice-op');
          assert.equal(other.status,404); assert.equal(other.body.response,undefined);
          const competing=await submit(token,'alice-op');
          assert.equal(competing.status,404); assert.equal(competing.body.response,undefined);
        }
        await h.tokens.drainSettlements();
        assert.equal(Number((await ledger(originalGrantId)).billed),25);
        assert.equal((await h.request('/usage/v2/model-keys/'+device.id,h.issuerToken,'DELETE')).status,200);
        assert.equal((await lookup(device.token,'device-op')).status,401);
      } finally { release(); }
      const stream=await streaming;
      assert.equal(stream.status,200);
      const events=(await stream.text()).split('\n').filter(line=>line.startsWith('data: ')).map(line=>JSON.parse(line.slice(6)));
      assert.ok(events.some(event=>event.type==='provider'));
      const final=events.find(event=>event.type==='operation').operation;
      assert.equal(final.account_id,account);
      assert.equal(final.actor_ref,null); assert.equal(final.user_id,null);
      await h.tokens.drainSettlements();
      const settled=await ledger(originalGrantId);
      assert.equal(Number(settled.entries),2); assert.equal(Number(settled.billed),50); assert.equal(Number(settled.overage),10);
      assert.equal((await submit(bob.token,'after-exhaustion')).status,402);
      assert.equal(h.state.calls,2);
    });

    await t.test('another source can independently reuse account and operation identifiers', async () => {
      const other=await h.identity.createIssuer({id:'second-source',label:'Second fixture',permissions,service_ids:[h.service.id]});
      await configure(other.issuer.id);
      const grantId=await grant(other.credential!);
      assert.notEqual(grantId,originalGrantId);
      const ticket=await issue(other.credential!,'tickets','first','actor-1');
      assert.equal((await lookup(ticket.token,'alice-op')).status,404);
      const result=await submit(ticket.token,'alice-op');
      assert.equal(result.status,200,JSON.stringify(result.body));
      assert.equal(result.body.issuer_id,other.issuer.id); assert.equal(result.body.account_id,account);
      await h.tokens.drainSettlements();
      assert.equal(Number((await ledger(grantId)).billed),25);
      assert.equal(Number((await ledger(originalGrantId)).billed),50);
      assert.equal(h.state.calls,3);
    });

    await t.test('operators see the source namespace and billing metadata; archive keeps the binding and invalidates prior access', async () => {
      const admin = 'synthetic-admin';
      const accounts = await h.request('/admin/api/usage/accounts?include_plan=1', admin);
      assert.equal(accounts.status, 200);
      const matching = accounts.body.items.filter((a: {externalIdentity?: {accountId: string}}) => a.externalIdentity?.accountId === account);
      assert.deepEqual(matching.map((a: {externalIdentity: {issuerId: string}}) => a.externalIdentity.issuerId).sort(), ['second-source', 'synthetic-product']);
      const target = matching.find((a: {externalIdentity: {issuerId: string}}) => a.externalIdentity.issuerId === 'synthetic-product');
      assert.equal(target.currentPlan.planId, planId);
      assert.equal(target.currentPlan.label, 'Fixture');
      assert.equal(target.currentPlan.sourceOwner, 'issuer:synthetic-product');
      assert.ok(target.currentPlan.expiresAt > Date.now());
      const plain = await h.request('/admin/api/usage/accounts', admin);
      assert.ok(plain.body.items.every((a: {currentPlan?: unknown}) => !Object.hasOwn(a, 'currentPlan')));
      const path = '/admin/api/usage/accounts/' + target.id;
      const requests = await h.request('/admin/api/usage/billing/accounts/' + target.id + '/requests', admin);
      assert.equal(requests.status, 200);
      const billed = requests.body.items.find((r: {operation_id: string}) => r.operation_id === 'alice-op');
      assert.equal(billed.actor_ref, 'actor-1');
      assert.equal(billed.credential_kind, 'ticket');
      const machine = requests.body.items.find((r: {operation_id: string}) => r.operation_id === 'device-op');
      assert.equal(machine.credential_kind, 'key');
      assert.equal(machine.actor_ref, null);
      assert.equal(machine.session_id, undefined);
      assert.equal(billed.billed_usd, 25);
      assert.equal(billed.response, undefined);
      assert.ok((await lookup(alice.token, 'alice-op')).body.response);
      await assert.rejects(h.repository.setMembership({accountId: target.id, userId: 'unused', requestId: 'member',
        expectedRevision: 0, actor: admin, state: 'active'}), { code: 'USAGE_ACCOUNT_FORBIDDEN' });
      const stop = await h.request(path + '/control', admin, 'POST', {request_key:'stop', expected_revision:1, state:'suspended'});
      assert.equal(stop.status, 200, JSON.stringify(stop.body));
      assert.equal((await h.request(path, admin, 'DELETE', {request_key:'archive', expected_revision:2})).status, 200);
      assert.equal((await h.request('/usage/v2/billing/grants', h.issuerToken, 'POST', {account_id:account, request_key:'recycle', plan_id:planId})).status, 403);
      const archived = await h.request(path, admin);
      assert.equal(archived.body.account.state, 'archived');
      assert.deepEqual(archived.body.account.externalIdentity, {issuerId:'synthetic-product', accountId:account});
      const preview = await h.request('/admin/api/usage/issuers/synthetic-product/deletion-preview', admin);
      assert.ok(preview.body.blockers.some((b: {code:string}) => b.code === 'ISSUER_EXTERNAL_BILLING_ACCOUNTS'));
      assert.equal((await h.request(path + '/restore', admin, 'POST', {request_key:'restore', expected_revision:3})).status, 200);
      assert.equal((await h.request(path + '/control', admin, 'POST', {request_key:'enable', expected_revision:4, state:'active'})).status, 200);
      assert.equal((await lookup(alice.token, 'alice-op')).status, 401);
      const renewed = await issue(h.issuerToken, 'tickets', 'restored-same-actor', 'actor-1');
      assert.ok((await lookup(renewed.token, 'alice-op')).body.response);
      assert.equal(Number((await ledger(originalGrantId)).billed), 50);
      assert.equal(h.state.calls, 3);
    });
  } finally { await h.close(); }
});


test('account capabilities report installed storage and leave legacy billing available on a partial upgrade', { skip: !enabled }, async () => {
  const h = await createUsageTestHarness({ issuerPermissions: permissions });
  try {
    const capabilities = () => h.request('/usage/v2/capabilities', '');
    const installed = await capabilities();
    assert.equal(installed.status, 200);
    assert.equal(installed.body.schema, 'bailing.account-capabilities.v2');
    assert.equal(installed.body.supported, true);
    assert.equal(installed.body.model_credentials.keys_path, '/usage/v2/model-keys');
    await h.pool.query('ALTER TABLE bz_usage_account_credentials DROP INDEX usage_account_credential_issue');
    assert.equal((await capabilities()).body.supported, false);
    await h.pool.query('ALTER TABLE bz_usage_account_credentials ADD UNIQUE INDEX issuance (issuer_id,kind,request_key)');
    assert.equal((await capabilities()).body.supported, true);
    await h.pool.query('ALTER TABLE bz_usage_billing_requests DROP COLUMN result_owner_id');
    const partial = await capabilities();
    for (const feature of ['billing','model_credentials','model_gateway']) assert.equal(partial.body[feature].supported, false);
    assert.equal((await h.request('/usage/v1/capabilities', '')).body.supported, true);
    const write = await h.request('/usage/v2/billing/grants', h.issuerToken, 'POST',
      {account_id:'partial', plan_id:'unused', request_key:'try'});
    assert.equal(write.status, 503);
    assert.equal(write.body.error, 'USAGE_UPGRADE_REQUIRED');
    const [[facts]] = await h.pool.query<RowDataPacket[]>('SELECT COUNT(*) AS mappings FROM bz_usage_external_accounts');
    assert.equal(Number(facts!.mappings), 0);
  } finally { await h.close(); }
});
