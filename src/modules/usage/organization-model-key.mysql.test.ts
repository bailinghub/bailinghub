import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import type { RowDataPacket } from 'mysql2/promise';
import { createUsageTestHarness } from './test-harness';

type Json = Record<string, any>;
async function php(data: Json): Promise<Json> {
  const fixture = fileURLToPath(new URL('../../../sdk/php7/tests/organization-model-core-http.php', import.meta.url));
  return new Promise((resolve, reject) => {
    const child = spawn('php', [fixture]);
    let output = '';
    child.stdout.on('data', b => { output += b; });
    child.on('error', reject);
    child.on('close', code => {
      if (code !== 0) return reject(new Error('PHP organization model fixture failed'));
      try { resolve(JSON.parse(output)); } catch (err) { reject(err); }
    });
    child.stdin.end(JSON.stringify(data));
  });
}

test('organization model keys: direct and exchanged PHP clients share durable billing and revocation fences', {
  skip: process.env.BAILING_USAGE_TEST_MYSQL !== '1', timeout: 60000,
}, async t => {
  const h = await createUsageTestHarness();
  try {
    const employee = await h.seedUser();
    const org = await h.repository.createAccount({requestId:randomUUID(),sourceId:'fixture-organization',sourceOwner:'hub',
      kind:'organization',label:'Synthetic organization',userId:employee.actor.userId});
    const issuer = await h.identity.createIssuer({id:'synthetic-server',label:'Synthetic host',permissions:[],
      service_ids:[h.service.id],account_ids:[org.id]});
    const base='/admin/api/usage/issuers/'+issuer.issuer.id;
    const path=base+'/organization-service-grants/'+org.id+'/'+h.service.id;
    const admin='synthetic-admin', opts={base_url:h.baseUrl,sdk:'php7'};
    const exchange={account_id:org.id,service_id:h.service.id,request_key:'org-session-1'};
    const mutate=(action:string,rev:number,key=randomUUID(),extra:Json={})=>
      h.request(path+'/model-key',admin,'PUT',{action,expected_revision:rev,request_key:key,...extra});
    const grant=(enabled:boolean,expected_revision:number)=>h.request(path,admin,'PUT',{enabled,expected_revision,request_key:randomUUID()});
    const stats=async ()=>(await h.pool.query<RowDataPacket[]>(`SELECT
      (SELECT COUNT(*) FROM bz_usage_users) AS people,(SELECT COUNT(*) FROM bz_usage_accounts WHERE kind='personal') AS personal,
      (SELECT COUNT(*) FROM bz_usage_members) AS members,(SELECT COUNT(*) FROM bz_usage_billing_ledger WHERE account_id=?) AS personal_charges`,[employee.accountId]))[0][0];
    const before=await stats();
    assert.equal((await h.request('/usage/v1/capabilities','unused')).body.organization_service.direct_model_key,true);
    const invalid = await h.request(path+'/model-key',admin,'PUT',{action:['issue'],expected_revision:0,request_key:randomUUID()});
    assert.equal(invalid.body.error,'USAGE_INVALID_INPUT');
    const issueKey = randomUUID();
    assert.equal((await mutate('issue',0)).status,403);
    assert.equal((await grant(true,0)).status,200);
    assert.equal((await mutate('issue',0)).body.error,'SERVICE_NOT_ENTITLED');
    await h.tokens.grant(org.id,{request_key:randomUUID(),expected_revision:0,plan_id:employee.subject});
    const [a,b] = await Promise.all([mutate('issue',0,issueKey),mutate('issue',0,issueKey)]);
    assert.equal(a.status,200); assert.equal(b.status,200);
    const original=a.body.credential || b.body.credential;
    assert.match(original,/^bhu_k_[A-Za-z0-9_-]{43}$/);
    assert.equal(Number(!!a.body.credential)+Number(!!b.body.credential),1);
    assert.equal(a.body.key_id,b.body.key_id);
    assert.equal((await mutate('revoke',1,issueKey)).body.error,'USAGE_IDEMPOTENCY_CONFLICT');
    assert.equal((await h.request(path+'/model-key',admin)).body.credential,undefined);
    assert.equal((await h.request('/usage/v1/organization-sessions/exchange',issuer.credential!,'POST',exchange)).body.error,'USAGE_FORBIDDEN');
    assert.equal((await h.request('/usage/v1/sessions/exchange',original,'POST',{})).status,401);
    assert.equal((await h.request('/usage/v1/model/tools',original)).status,403);
    const optsKey={...opts,model_key:original};
    const directory=await php({...optsKey,action:'models'});
    assert.equal(directory.ok,true); assert.equal(directory.data.items[0].service_id,h.service.id);
    assert.equal(directory.data.user_id,null);
    const payload={operation_id:'org-counter-001',service_id:h.service.id,messages:[{role:'user',content:'Synthetic question.'}]};
    const sent=await php({...optsKey,action:'request',input:payload});
    assert.equal(sent.ok,true); assert.equal(sent.data.result_state,'complete');
    assert.equal(sent.data.account_id,org.id); assert.equal(sent.data.actor_type,'organization_service');
    assert.equal(sent.data.user_id,null); assert.equal(h.state.calls,1);
    // Opt the same host into the short-session path only after exercising direct Key alone.
    const updated=await h.request(base+'/billing-policy',admin,'PUT',{request_key:randomUUID(),expected_revision:0,
      permissions:['identity:exchange','organization:exchange'],account_ids:[org.id],service_ids:[h.service.id],plan_ids:[]});
    assert.equal(updated.status,200);
    const optsSession={...opts,sdk:'php',issuer_token:issuer.credential,exchange};
    const repeated=await php({...optsSession,action:'request',input:payload});
    assert.equal(repeated.ok,true); assert.equal(repeated.session.userId,null); assert.equal(h.state.calls,1);
    const conflict=await php({...optsSession,action:'request',input:{...payload,messages:[{role:'user',content:'Changed'}]}});
    assert.equal(conflict.code,'USAGE_IDEMPOTENCY_CONFLICT');
    h.state.mode='stream';
    const streaming=php({...optsKey,action:'stream',input:{...payload,operation_id:'org-counter-002'}});
    for (let i=0;i<150 && !h.state.release;i++) await delay(20);
    assert.ok(h.state.release); h.state.release();
    const streamed=await streaming;
    assert.equal(streamed.ok,true); assert.ok(streamed.event_types.includes('provider')); assert.equal(h.state.calls,2);
    const rotated=await mutate('rotate',1);
    assert.equal(rotated.status,200); assert.notEqual(rotated.body.key_id,a.body.key_id);
    const replacement=rotated.body.credential;
    assert.equal((await php({...optsKey,action:'models'})).status,401);
    const receipts=[];
    for (const [index,op] of ['org-counter-001','org-counter-002'].entries()) {
      let saved: Json;
      for (let i=0;;i++) {
        saved=await php({...opts,model_key:replacement,action:'result',operation_id:op});
        if (saved.data?.billing_state==='settled' || i>=30) break;
        await delay(20);
      }
      assert.equal(saved.data?.billing_state,'settled'); assert.equal(saved.data.actor_type,'organization_service');
      assert.equal(saved.data.account_id,org.id); assert.equal(saved.data.principal_id,sent.data.principal_id);
      assert.equal(saved.data.user_id,null); assert.ok(saved.data.billed_usd>0); assert.equal(h.state.calls,2);
      receipts.push({terminal_request:index+1,actor_type:saved.data.actor_type,account_id:'synthetic-organization',
        service_id:saved.data.service_id,operation_id:op,billing_state:saved.data.billing_state,billed_usd:saved.data.billed_usd});
    }
    const [ledger]=await h.pool.query<RowDataPacket[]>('SELECT COUNT(*) AS n FROM bz_usage_billing_ledger WHERE account_id=?',[org.id]);
    assert.equal(Number(ledger[0]!.n),2); assert.deepEqual(await stats(),before);
    const session=(await h.request('/usage/v1/organization-sessions/exchange',issuer.credential!,'POST',exchange)).body;
    assert.equal((await grant(false,1)).status,200);
    assert.equal((await php({...opts,model_key:replacement,action:'models'})).status,403);
    assert.equal((await grant(true,2)).status,200);
    assert.equal((await h.request('/usage/v1/model/models',session.credential)).body.error,'USAGE_IDENTITY_EXPIRED');
    assert.equal((await php({...opts,model_key:replacement,action:'models'})).status,401);
    assert.equal((await h.request(path+'/model-key',admin)).body.state,'invalidated');
    assert.equal((await mutate('revoke',2)).body.state,'revoked');
    assert.equal((await mutate('issue',3,randomUUID(),{expires_at:Date.now()-1})).status,400);
    assert.equal(h.state.calls,2);
    t.diagnostic('synthetic_org_key_receipt '+JSON.stringify({receipts,provider_dispatches:2,ledger_rows:2,
      personal_accounts_created:0,personal_charges:0,changed_body:conflict.code,shared_operation_after_exchange:true}));
  } finally { await h.close(); }
});
