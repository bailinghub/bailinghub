import assert from 'node:assert/strict';
import test from 'node:test';
import type { RowDataPacket } from 'mysql2/promise';
import { createUsageTestHarness } from './test-harness';
import type { UsageIssuerPermission } from './identity';
import { externalAccountId } from './external-account';

test('account numbers are opaque UTF-8 identifiers', () => {
  for (const id of ['001', '001/É', '001/E\u0301', '𝄞', '有 空格']) assert.equal(externalAccountId(id),id);
  for (const id of ['', ' 001', 'a\n', '\uD800', '界'.repeat(43)]) assert.throws(() => externalAccountId(id));
});

test('source-scoped accounts and orders through the public billing API', {skip:process.env.BAILING_USAGE_TEST_MYSQL !== '1'}, async () => {
  const permissions: UsageIssuerPermission[] = ['usage:read','accounts:grant','accounts:replace','accounts:reset','accounts:control','accounts:use'];
  const h = await createUsageTestHarness({issuerPermissions:permissions});
  try {
    const base = '/usage/v2/billing/', token = h.issuerToken;
    for (const id of ['basic','plus','other']) {
      await h.tokens.putPlan({id,label:id,expected_revision:0,config:{mode:'credits',priceUsd:12,serviceIds:[h.service.id],
        multiplier:1,duration:{unit:'day',count:5}}});
    }
    const policy = (who: string, revision: number, allow: UsageIssuerPermission[]) =>
      h.request('/admin/api/usage/issuers/'+who+'/billing-policy','synthetic-admin','PUT',{request_key:'policy-'+revision,
        expected_revision:revision,permissions:allow,plan_ids:['basic','plus'],service_ids:[h.service.id],account_ids:[]});
    const source = await h.identity.createIssuer({id:'different-source',label:'Another source',permissions,service_ids:[h.service.id]});
    for (const who of ['synthetic-product',source.issuer.id]) assert.equal((await policy(who,0,permissions)).status,200);
    const ref='01/共享 🟦', input={account_id:ref,plan_id:'basic',request_key:'sale-1'};
    const post=(path:string,body:unknown,credential=token)=>h.request(base+path,credential,'POST',body);
    const summary=(id:string,credential=token)=>h.request(base+'summary?account_id='+encodeURIComponent(id),credential);
    assert.equal((await summary(ref)).status,404);
    const orders=await Promise.all(Array.from({length:5},()=>post('grants',input)));
    for(const order of orders) {assert.equal(order.status,200);assert.deepEqual(order.body,orders[0]!.body);}
    const first=orders[0]!.body;
    assert.equal(first.outcome,'granted'); assert.equal(first.grant.accountId,ref);
    assert.equal((await post('grants',{...input,account_id:'another'})).body.error,'USAGE_IDEMPOTENCY_CONFLICT');
    assert.equal((await summary('another')).status,404);
    assert.equal((await post('grants',{...input,plan_id:'plus'})).body.error,'USAGE_IDEMPOTENCY_CONFLICT');
    const next=await post('grants',{...input,request_key:'new-order'});
    assert.equal(next.body.outcome,'already_has_plan'); assert.equal(next.body.grant.id,first.grant.id);
    assert.equal((await post('grants',{...input,account_id:'refused',request_key:'denied',plan_id:'other'})).status,403);
    assert.equal((await summary('refused')).status,404);
    assert.equal((await summary(ref,source.credential!)).status,404);
    const independent=await post('grants',input,source.credential!);
    assert.equal(independent.status,200); assert.notEqual(independent.body.grant.id,first.grant.id);
    const parallel=await Promise.all(['separate1','separate2'].map(request_key=>post('grants',{...input,account_id:'racing',request_key})));
    assert.deepEqual(parallel.map(x=>x.body.outcome).sort(),['already_has_plan','granted']);
    assert.equal(parallel[0]!.body.grant.id,parallel[1]!.body.grant.id);

    // A business login may arrive before the first sale commits. Ticket issuance cannot create a second account.
    const loginRef = 'first-login';
    const ticketOrder = { account_id: loginRef, actor_ref: 'visitor', request_key: 'first-visit', service_id: h.service.id };
    const signAfterLogin = () => h.request('/usage/v2/model-tickets', token, 'POST', ticketOrder);
    assert.equal((await signAfterLogin()).body.error, 'USAGE_ACCOUNT_FORBIDDEN');
    assert.equal((await summary(loginRef)).status, 404);
    const sale = { account_id: loginRef, plan_id: 'basic', request_key: 'first-sale' };
    const [opening, firstVisit, retry] = await Promise.all([post('grants', sale), signAfterLogin(), post('grants', sale)]);
    assert.equal(opening.body.outcome, 'granted');
    assert.deepEqual(opening.body, retry.body);
    assert.ok(firstVisit.status === 200 || firstVisit.body.error === 'USAGE_ACCOUNT_FORBIDDEN');
    const signed = await signAfterLogin();
    assert.equal(signed.status, 200);
    assert.equal(signed.body.account_id, loginRef);
    assert.equal((await summary(loginRef)).body.grant.id, opening.body.grant.id);

    const change={account_id:ref,expected_revision:1,plan_id:'plus',request_key:'change'};
    assert.equal((await post('replacements',change)).body.outcome,'replaced');
    assert.equal((await post('replacements',{...change,request_key:'late'})).body.error,'USAGE_REVISION_CONFLICT');
    const before=(await summary(ref)).body;
    assert.equal(before.management.actions.grant.reason,'USAGE_PLAN_ALREADY_GRANTED');
    assert.deepEqual(before.management.actions.replace.plan_ids.sort(),['basic','plus']);
    assert.equal(before.management.actions.reset.allowed,true);
    assert.equal(before.management.actions.suspend.allowed,true);
    assert.equal(before.management.actions.resume.allowed,false);
    const reset=await post('resets',{account_id:ref,request_key:'reset',expected_revision:2});
    assert.equal(reset.body.outcome,'reset');assert.equal(reset.body.grant.expiresAt,before.expiresAt);
    assert.equal((await post('controls',{account_id:ref,request_key:'stop',expected_revision:3,state:'suspended'})).body.outcome,'suspended');
    assert.equal((await post('grants',input)).body.grant.id,first.grant.id);
    const current=(await summary(ref)).body; assert.equal(current.grant.revision,4);assert.equal(current.grant.state,'suspended');
    assert.equal(current.management.actions.resume.allowed,true);
    assert.equal(current.management.actions.reset.allowed,false);
    await h.pool.query('UPDATE bz_usage_billing_grants SET expires_at=starts_at+1 WHERE id=?',[reset.body.grant.id]);
    const expired=(await summary(ref)).body;
    assert.equal(expired.management.actions.resume.reason,'SERVICE_NOT_ENTITLED');
    assert.equal((await post('controls',{account_id:ref,request_key:'expired',expected_revision:4,state:'active'})).body.error,'SERVICE_NOT_ENTITLED');
    assert.equal((await policy('synthetic-product',1,['usage:read','accounts:grant'])).status,200);
    assert.equal((await post('controls',{account_id:ref,request_key:'start',expected_revision:4,state:'active'})).status,403);
    const [facts]=await h.pool.query<RowDataPacket[]>(`SELECT (SELECT COUNT(*) FROM bz_usage_external_accounts) AS refs,
      (SELECT COUNT(*) FROM bz_usage_members) AS members,(SELECT COUNT(*) FROM bz_usage_users) AS people,
      (SELECT COUNT(*) FROM bz_usage_sessions) AS sessions,(SELECT COUNT(*) FROM bz_usage_billing_action_audit) AS audit`);
    assert.deepEqual([facts[0]!.refs,facts[0]!.members,facts[0]!.people,facts[0]!.sessions,facts[0]!.audit].map(Number),[4,0,0,0,7]);
  } finally {await h.close();}
});
