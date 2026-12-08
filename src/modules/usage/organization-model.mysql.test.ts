// Synthetic loopback provider and isolated MySQL schema shared by independently restarted HTTP gateways.
import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import type { RowDataPacket } from 'mysql2/promise';
import { createUsageTestHarness } from './test-harness';
import { setOrganizationGrant } from './organization-identity';

const enabled = process.env.BAILING_USAGE_TEST_MYSQL === '1';
const base = '/usage/v1/model';
const input = (operation_id: string) => ({ operation_id, messages: [{ role: 'user', content: 'Synthetic product question' }] });

async function fixture() {
  const h = await createUsageTestHarness();
  try {
    const existingHuman = await h.seedUser();
    const createAccount = (label: string) => h.repository.createAccount({ kind: 'organization', label, requestId: randomUUID(),
      sourceOwner: 'hub', sourceId: label, userId: existingHuman.actor.userId });
    const org = await createAccount('synthetic-org'), other = await createAccount('synthetic-other');
    const source = await h.identity.createIssuer({ id: 'synthetic-pos', label: 'Synthetic host',
      permissions: ['organization:exchange','identity:exchange'], account_ids: [org.id,other.id], service_ids: [h.service.id] });
    const setGrant = (expected_revision: number, state: boolean, accountId = org.id) => setOrganizationGrant(h.repository, source.issuer.id, accountId, h.service.id,
      { expected_revision, enabled: state, request_key: randomUUID() }, 'synthetic-admin');
    for (const account of [org,other]) {
      await setGrant(0, true, account.id);
      await h.tokens.grant(account.id, { plan_id: existingHuman.subject, expected_revision: 0, request_key: randomUUID() });
    }
    const exchange = (accountId = org.id) => h.identity.exchangeOrganization(source.credential!, {
      request_key: randomUUID(), account_id: accountId, service_id: h.service.id,
    });
    const token = (await exchange()).credential;
    const model = (token: string, operation: ReturnType<typeof input>) => h.request(base+'/requests', token, 'POST', operation);
    const recover = (token: string, id: string) => h.request(base+'/requests/'+id, token);
    const count = async (sql: string, params: unknown[] = []) => Number((await h.pool.query<RowDataPacket[]>(sql, params))[0][0]!.n);
    return { ...h, org, other, existingHuman, source, setGrant, exchange, token, model, recover, count };
  } catch (e) { await h.close(); throw e; }
}

async function startGatewayProcess(database: string, cfg: Awaited<ReturnType<typeof fixture>>['cfg']) {
  const filename = fileURLToPath(new URL('./test-fixtures/organization-model-host.ts', import.meta.url));
  const child = fork(filename, [], { execArgv: ['--import', 'tsx'], stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  const exited = once(child, 'exit');
  try {
    const started = once(child, 'message', { signal: AbortSignal.timeout(10_000) });
    child.send({ database, cfg });
    const [baseUrl] = await started;
    assert.match(baseUrl, /^http:\/\/127\.0\.0\.1:\d+$/);
    return {
      baseUrl,
      async stop(signal: NodeJS.Signals = 'SIGTERM') {
        child.kill(signal);
        const [code, actualSignal] = await exited;
        assert.equal(code, null);
        assert.equal(actualSignal, signal);
      },
    };
  } catch (err) {
    child.kill('SIGKILL');
    await exited;
    throw err;
  }
}

test('organization chat admits only chat, separates principals and recovers with replacement credentials across processes', { skip: !enabled }, async t => {
  const h = await fixture();
  try {
    await h.repository.setMembership({requestId:randomUUID(),accountId:h.org.id,userId:h.existingHuman.actor.userId,state:'revoked',expectedRevision:1,actor:'synthetic'});
    assert.equal(await h.count("SELECT COUNT(*) n FROM bz_usage_members WHERE account_id=? AND state='active'",[h.org.id]),0);
    const directory = await h.request(base+'/models', h.token);
    assert.equal(directory.status, 200);
    assert.equal(directory.body.actor_type,'organization_service'); assert.equal(directory.body.user_id,null);
    assert.deepEqual(directory.body.items.map((s:{service_id:string})=>s.service_id),[h.service.id]);
    assert.equal(directory.body.items[0].max_tools, 0);
    assert.equal(directory.body.items[0].provider_options.includes('parallel_tool_calls'), false);
    const employeeModel = (await h.request(base + '/models', h.existingHuman.token)).body.items[0];
    assert.equal(employeeModel.max_tools, 128);
    assert.ok(employeeModel.provider_options.includes('parallel_tool_calls'));
    const persistentId = 'synthetic-org-chat-1';
    const database = (await h.pool.query<RowDataPacket[]>('SELECT DATABASE() AS name'))[0][0]!.name;
    const requestInit = (credential: string) => ({
      method: 'POST', headers: { authorization: 'Bearer ' + credential, 'content-type': 'application/json' },
      body: JSON.stringify(input(persistentId)),
    });
    const writer = await startGatewayProcess(database, h.cfg);
    try {
      h.state.mode = 'delay';
      const disconnect = new AbortController();
      const first = fetch(writer.baseUrl + base + '/requests', { ...requestInit(h.token), signal: disconnect.signal });
      for (let n = 0; n < 300 && !h.state.release; n++) await delay(10);
      assert.ok(h.state.release, 'writer dispatched to the provider');
      disconnect.abort();
      await assert.rejects(first, { name: 'AbortError' });
      h.state.release();
      for (let n = 0; n < 300 && !await h.count('SELECT COUNT(*) n FROM bz_usage_billing_ledger WHERE account_id=?', [h.org.id]); n++) await delay(10);
      assert.equal(await h.count('SELECT COUNT(*) n FROM bz_usage_billing_ledger WHERE account_id=?', [h.org.id]), 1);
    } finally {
      h.state.mode = 'ok';
      h.state.release?.();
      await writer.stop('SIGKILL');
    }
    const newCred = await h.exchange();
    assert.notEqual(newCred.credential, h.token);
    const reader = await startGatewayProcess(database, h.cfg);
    let receipt;
    try {
      const get = await fetch(reader.baseUrl + base + '/requests/' + persistentId, { headers: { authorization: 'Bearer ' + newCred.credential } });
      receipt = { status: get.status, body: await get.json() as Record<string, unknown> };
      const retry = await fetch(reader.baseUrl + base + '/requests', requestInit(newCred.credential));
      assert.equal(retry.status, 200);
      assert.deepEqual(await retry.json(), receipt.body);
    } finally { await reader.stop(); }
    assert.equal(receipt.status,200); assert.equal(receipt.body.user_id,null);
    assert.equal(receipt.body.account_id,h.org.id); assert.equal(receipt.body.principal_id,directory.body.principal_id);
    assert.equal(receipt.body.issuer_id,h.source.issuer.id); assert.equal(receipt.body.billing_state,'settled'); assert.equal(receipt.body.billed_usd,25);
    t.diagnostic(JSON.stringify({actor_type:receipt.body.actor_type,account_id:'fixture-org',service_id:receipt.body.service_id,
      operation_id:receipt.body.operation_id,billing_state:receipt.body.billing_state,billed_usd:receipt.body.billed_usd}));
    const retried = await h.model(newCred.credential,input(persistentId));
    assert.deepEqual(retried.body,receipt.body);
    const changed = await h.model(newCred.credential,{...input(persistentId),messages:[{role:'user',content:'Changed original'}]});
    assert.equal(changed.status,409); assert.equal(changed.body.error,'USAGE_IDEMPOTENCY_CONFLICT');
    assert.equal((await h.recover((await h.exchange(h.other.id)).credential,persistentId)).status,404);
    assert.equal((await h.recover(h.existingHuman.token,persistentId)).status,404);
    const otherSource = await h.identity.createIssuer({id:'other-pos',label:'Second host',permissions:['organization:exchange'],account_ids:[h.org.id],service_ids:[h.service.id]});
    await setOrganizationGrant(h.repository,otherSource.issuer.id,h.org.id,h.service.id,{request_key:randomUUID(),enabled:true,expected_revision:0},'synthetic');
    const otherSourceSession = await h.identity.exchangeOrganization(otherSource.credential!,{request_key:randomUUID(),account_id:h.org.id,service_id:h.service.id});
    assert.equal((await h.recover(otherSourceSession.credential,persistentId)).status,404);
    for (const path of ['/summary','/tools']) assert.equal((await h.request(base+path,h.token)).status,403);
    assert.equal((await h.request(base+'/tools/requests',h.token,'POST',{})).status,403);
    assert.equal((await h.request(base+'/requests/'+persistentId+'/cancel',h.token,'POST',{})).status,403);
    for (const extension of [{ tools: [] }, { tool_choice: 'auto' }, { provider_options: { parallel_tool_calls: true } }, { messages: [{ role: 'tool', content: 'Result', tool_call_id: 'call' }] }]) {
      assert.equal((await h.request(base+'/requests', h.token, 'POST', {...input('synthetic-tool'),...extension})).status,403);
    }
    assert.equal((await h.request(base+'/requests',h.token,'POST',{...input('forbidden-model'),service_id:'unlisted'})).body.error,'SERVICE_NOT_ENTITLED');
    assert.equal(h.state.calls,1);
    assert.equal(await h.count('SELECT COUNT(*) n FROM bz_usage_billing_ledger WHERE account_id=?',[h.org.id]),1);
    assert.equal(await h.count("SELECT COUNT(*) n FROM bz_usage_accounts WHERE kind='personal'"),1);
    const staffSeed = await h.identity.exchange(h.source.credential!, {request_key:randomUUID(),tenant:'host',subject:'staff',service_id:h.service.id});
    await h.repository.setMembership({requestId:randomUUID(),accountId:h.org.id,userId:staffSeed.session.userId,state:'active',expectedRevision:0,actor:'synthetic'});
    const staff = await h.identity.exchange(h.source.credential!,{request_key:randomUUID(),tenant:'host',subject:'staff',service_id:h.service.id,account_id:h.org.id});
    assert.equal((await h.recover(staff.credential,persistentId)).status,404);
    const staffRun = await h.model(staff.credential,input(persistentId));
    assert.equal(staffRun.body.actor_type,'user'); assert.equal(staffRun.body.user_id,staff.session.userId);
    assert.equal((await h.model(newCred.credential,input('second-terminal'))).status,200);
    await h.tokens.drainSettlements();
    assert.equal(h.state.calls,3);
    assert.equal((await h.tokens.summary(h.org.id)).consumedUsd,75);
    assert.equal((await h.tokens.summary(staffSeed.session.accountId)).consumedUsd,0);
    const audit = await h.request('/admin/api/usage/billing/accounts/' + h.org.id + '/requests', 'synthetic-admin');
    assert.equal(audit.status, 200);
    const audited = (audit.body.items as Record<string, unknown>[]).filter(row => row.operation_id === persistentId);
    assert.equal(audited.length, 2);
    const systemRow = audited.find(row => row.actor_type === 'organization_service')!;
    assert.equal(systemRow.user_id, null);
    assert.equal(systemRow.issuer_id, h.source.issuer.id);
    assert.equal(systemRow.principal_id, directory.body.principal_id);
    const userRow = audited.find(row => row.actor_type === 'user')!;
    assert.equal(userRow.user_id, staff.session.userId);
    assert.equal('principal_id' in userRow, false);
  } finally { await h.close(); }
});

test('stream disconnect and session revocation after dispatch still settle exactly one organization charge; fresh session replays original SSE', {skip:!enabled},async () => {
  const h=await fixture();
  try {
    h.state.mode='stream';
    const session=await h.exchange(), operation=input('synthetic-stream');
    const response=await fetch(h.baseUrl+base+'/requests/stream',{method:'POST',headers:{authorization:'Bearer '+session.credential,'content-type':'application/json'},body:JSON.stringify(operation)});
    assert.equal(response.status,200);
    const reader=response.body!.getReader(); await reader.read(); await reader.cancel();
    for (let n=0; n<100 && !h.state.release; n++) await delay(10);
    assert.ok(h.state.release);
    await h.setGrant(1,false);
    h.state.release();
    for (let n=0; n<100 && !await h.count('SELECT COUNT(*) n FROM bz_usage_billing_ledger WHERE account_id=?',[h.org.id]); n++) await delay(10);
    assert.equal(await h.count('SELECT COUNT(*) n FROM bz_usage_billing_ledger WHERE account_id=?',[h.org.id]),1);
    assert.notEqual((await h.recover(session.credential,operation.operation_id)).status,200);
    await h.setGrant(2,true);
    const renewed=await h.exchange();
    const replay=await fetch(h.baseUrl+base+'/requests/stream',{method:'POST',headers:{authorization:'Bearer '+renewed.credential,'content-type':'application/json'},body:JSON.stringify(operation)});
    assert.equal(replay.status,200);
    const events=(await replay.text()).trim().split('\n\n').map(e=>JSON.parse(e.slice(6)));
    assert.deepEqual(events.map(e=>e.type),['operation']);
    const recovered=await h.recover(renewed.credential,operation.operation_id);
    assert.equal(recovered.body.billing_state,'settled'); assert.equal(recovered.body.response.format,'sse');
    assert.equal(recovered.body.user_id,null); assert.equal(recovered.body.billed_usd,25);
    assert.deepEqual(events[0].operation,recovered.body); assert.equal(h.state.calls,1);
  } finally { await h.close(); }
});

test('dispatch fence rechecks organization scope, credential expiry, plan expiry and allowance after admission', {skip:!enabled}, async () => {
  const h=await fixture();
  try {
    const original=h.tokens.commitDispatch.bind(h.tokens);
    let before=async () => {};
    h.tokens.commitDispatch=async (id,actor)=>{await before(); return original(id,actor);};
    before=async()=>{await h.setGrant(1,false);};
    const revoked=await h.model(h.token,input('revoked-before-dispatch'));
    assert.equal(revoked.status,403);
    await h.setGrant(2,true);
    const second=await h.exchange();
    before=async()=>{await h.pool.query('UPDATE bz_usage_organization_sessions SET expires_at=0 WHERE id=?',[second.session.sessionId]);};
    const expired=await h.model(second.credential,input('expired-before-dispatch'));
    assert.equal(expired.status,401);
    const third=await h.exchange();
    before=async()=>{await h.pool.query('UPDATE bz_usage_billing_periods SET consumed_usd=allowance_usd WHERE grant_id IN (SELECT grant_id FROM bz_usage_billing_heads WHERE account_id=?)',[h.org.id]);};
    assert.equal((await h.model(third.credential,input('depleted-before-dispatch'))).body.error,'ALLOWANCE_INSUFFICIENT');
    await h.pool.query('UPDATE bz_usage_billing_periods SET consumed_usd=0 WHERE grant_id IN (SELECT grant_id FROM bz_usage_billing_heads WHERE account_id=?)',[h.org.id]);
    before=async()=>{await h.pool.query('UPDATE bz_usage_billing_grants SET expires_at=1 WHERE account_id=?',[h.org.id]);};
    assert.equal((await h.model(third.credential,input('plan-expired-before-dispatch'))).body.error,'SUBSCRIPTION_EXPIRED');
    assert.equal(h.state.calls,0);
    assert.equal(await h.count("SELECT COUNT(*) n FROM bz_usage_billing_requests WHERE account_id=? AND state='cancelled' AND fence IS NULL",[h.org.id]),4);
    assert.equal(await h.count('SELECT COUNT(*) n FROM bz_usage_billing_ledger WHERE account_id=?',[h.org.id]),0);
  } finally {await h.close();}
});
