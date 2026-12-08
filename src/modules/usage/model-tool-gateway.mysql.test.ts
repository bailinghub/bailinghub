import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { createUsageTestHarness } from './test-harness';
import { handleModelGatewayApiFor } from './model-gateway';
import type { UsageServiceConfig } from './contracts';
import type { RowDataPacket } from 'mysql2/promise';

const enabled = process.env.BAILING_USAGE_TEST_MYSQL === '1';
async function fixture(options: {response?: () => Response | Promise<Response>; chat?: typeof fetch} = {}) {
  const h = await createUsageTestHarness();
  const modelId = 'synthetic/image-model', endpointId = 'synthetic-image-provider';
  const pricing = {source:'openrouter' as const,kind:'image' as const,modelId,endpointId};
  const snapshot = {...pricing,currency:'USD',fetchedAt:Date.now(),lines:[
    {billable:'input_image',unit:'image',costUsd:'0.01',variant:'1k'},
    {billable:'output_image',unit:'image',costUsd:'0.2',variant:'1k'},
  ]};
  await h.pool.query('INSERT INTO bz_usage_price_snapshots(cache_key,snapshot_json,fetched_at) VALUES(?,?,?)',[
    createHash('sha256').update(`image:${modelId}`).digest('hex'),JSON.stringify({fetchedAt:Date.now(),items:[{id:endpointId,pricing:snapshot}]}),Date.now(),
  ]);
  const config: UsageServiceConfig = {...h.service.config,purpose:'tool',model:'synthetic-image',pricing,
    tool:{name:'generate_image',capability:'image_generation',description:'Generate a synthetic test image.',outputs:['image'],adapter:'aliyun-image',parameters:[
      {name:'prompt',type:'string',required:true,description:'Synthetic image description'},
      {name:'n',type:'number',required:false,description:'Image count'},
    ]}};
  const image = await h.repository.putService({id:'synthetic-image',label:'Synthetic image tool',expectedRevision:0,config});
  const excluded = await h.repository.putService({id:'unselected-image',label:'Unselected synthetic tool',expectedRevision:0,config});
  const pending = await h.repository.putService({id:'pending-video',label:'Declaration only',expectedRevision:0,config:{...config,pricing:undefined,tool:{...config.tool!,name:'generate_video',capability:'video_generation',outputs:['video'],adapter:'pending'}}});
  const user = await h.identity.exchange(h.issuerToken,{request_key:randomUUID(),tenant:'synthetic',subject:randomUUID(),service_id:h.service.id,model_access:'token_gateway'});
  const plan = await h.tokens.putPlan({id:'image-plan',label:'Synthetic shared USD allowance',expected_revision:0,config:{mode:'periodic',periodAllowanceUsd:100,priceUsd:100,multiplier:1.5,periodUnit:'week',duration:{unit:'month',count:1},serviceIds:[h.service.id,image.id,pending.id]}});
  await h.tokens.grant(user.session.accountId,{request_key:randomUUID(),plan_id:plan.id,expected_revision:0});
  let release!:()=>void;
  const responseGate = new Promise<void>(resolve=>{release=resolve;});
  const calls: Array<{url:string;body:Record<string,unknown>}> = [];
  const fetcher: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url === 'https://synthetic.invalid/v1/chat/completions' && options.chat) return options.chat(input, init);
    assert.equal(url,'https://synthetic.invalid/v1/images/generations');
    calls.push({url,body:JSON.parse(String(init?.body))});
    await responseGate;
    if (options.response) return options.response();
    return new Response(JSON.stringify({id:'synthetic-provider-request',data:[{url:'https://synthetic.invalid/generated.png'}],usage:{input_image_count:0,output_image_count:1,output_image_type:'1k',output_width:1024,output_height:1024}}),{status:200,headers:{'content-type':'application/json'}});
  };
  const server = createServer(async(req,res)=>{
    if(!await handleModelGatewayApiFor({usage:h.repository,cfg:{llmCredentials:{synthetic:{base_url:'https://synthetic.invalid/v1',api_key:'REPLACE_ME'}}},fetcher},req,res,new URL(req.url!,'http://localhost'))) {res.writeHead(404);res.end();}
  }).listen(0,'127.0.0.1');await once(server,'listening');
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  async function request(path:string,method='GET',body?:unknown,credential=user.credential) {
    const response = await fetch(base+path,{method,headers:{authorization:`Bearer ${credential}`,'content-type':'application/json'},...(body === undefined?{}:{body:JSON.stringify(body)})});
    return {status:response.status,body:await response.json() as Record<string,any>};
  }
  const input = (serviceId=image.id) => ({operation_id:randomUUID(),service_id:serviceId,conversation_id:'original-conversation',turn_id:'original-turn',arguments:{prompt:'Synthetic test image',n:1}});
  async function settled(operationId:string,token=user.credential,version='v1') {
    for(let i=0;i<300;i++) {
      const r = await request(`/usage/${version}/model/requests/${operationId}`, 'GET', undefined, token);
      assert.equal(r.status,200,JSON.stringify(r.body));
      if(r.body.billing_state==='settled') return r.body;
      await delay(10);
    }
    throw new Error('Synthetic image operation did not settle');
  }
  return {...h,image,excluded,pending,user,plan,calls,input,request,release,settled,coreRequest:h.request,
    async close(){release();server.close();server.closeAllConnections();h.repository.backgroundWork.beginDrain();assert.equal(await h.repository.backgroundWork.drain(5000),true,'Synthetic model-tool background drain timed out');await h.close();},
  };
}

test('image HTTP returns pending before provider result; image-count receipt settles shared USD without invented Tokens', {skip:!enabled}, async()=>{
  const h=await fixture();try{
    const input=h.input(), first=await h.request('/usage/v1/model/tools/requests','POST',input);
    assert.equal(first.status,202);assert.equal(first.body.result_state,'pending');assert.equal(first.body.billing_state,'pending');
    assert.equal(h.calls.length,1);assert.equal(h.calls[0]!.body.model,'synthetic-image');
    h.release();const done=await h.settled(input.operation_id);
    assert.equal(done.result_state,'complete');assert.equal(done.usage,null);assert.equal(done.raw_usage.outputImageCount,1);
    assert.equal(done.reference_cost_usd,0.2);assert.equal(done.billed_usd,0.3);assert.equal(done.response.outputs[0].type,'image');
    const summary=await h.tokens.summary(h.user.session.accountId);assert.equal(summary.availableUsd,99.7);assert.equal(summary.presentation.remaining,99.7);
  }finally{await h.close();}
});

test('lost image ACK and repeated original POST/GET reuse one generation and one ledger entry', {skip:!enabled},async()=>{
  const h=await fixture();try{
    const input=h.input();await h.request('/usage/v1/model/tools/requests','POST',input);
    const retry=await h.request('/usage/v1/model/tools/requests','POST',input);assert.equal(retry.status,202);assert.equal(h.calls.length,1);
    h.release();const done=await h.settled(input.operation_id);
    const recovered=await h.request('/usage/v1/model/tools/requests','POST',input);assert.equal(recovered.status,200);assert.deepEqual(recovered.body,done);assert.equal(h.calls.length,1);
    const changed=await h.request('/usage/v1/model/tools/requests','POST',{...input,arguments:{prompt:'Changed'}});assert.equal(changed.status,409);assert.equal(h.calls.length,1);
    const [rows]=await h.pool.query<any[]>('SELECT COUNT(*) n FROM bz_usage_billing_ledger WHERE account_id=?',[h.user.session.accountId]);assert.equal(Number(rows[0].n),1);
  }finally{await h.close();}
});

test('cancelled image keeps late cost evidence but never re-exposes outputs or dispatches another generation', {skip:!enabled},async()=>{
  const h=await fixture();try{
    const input=h.input();await h.request('/usage/v1/model/tools/requests','POST',input);
    const cancelled=await h.request(`/usage/v1/model/requests/${input.operation_id}/cancel`,'POST',{});assert.equal(cancelled.status,200);assert.equal(cancelled.body.result_state,'cancelled');
    h.release();const done=await h.settled(input.operation_id);assert.equal(done.result_state,'cancelled');assert.equal('response' in done,false);assert.equal(done.billed_usd,0.3);
    const retry=await h.request('/usage/v1/model/tools/requests','POST',input);assert.equal(retry.body.result_state,'cancelled');assert.equal('response' in retry.body,false);assert.equal(h.calls.length,1);
  }finally{await h.close();}
});

test('tool and chat directories stay separate; pending or unselected tools never reach provider', {skip:!enabled},async()=>{
  const h=await fixture();try{
    const models=await h.request('/usage/v1/model/models'),tools=await h.request('/usage/v1/model/tools');
    assert.equal(models.status,200);assert.deepEqual(models.body.items.map((i:any)=>i.service_id),[h.service.id],JSON.stringify({models:models.body,summary:await h.tokens.summary(h.user.session.accountId),now:Date.now()}));
    assert.deepEqual(tools.body.items.map((i:any)=>i.service_id),[h.image.id]);
    assert.equal(tools.body.unavailable_items.find((i:any)=>i.service_id===h.pending.id).code,'MODEL_TOOL_ADAPTER_NOT_READY');
    const unselected=await h.request('/usage/v1/model/tools/requests','POST',h.input(h.excluded.id));assert.equal(unselected.status,403);
    const pending=await h.request('/usage/v1/model/tools/requests','POST',h.input(h.pending.id));assert.equal(pending.status,400);assert.equal(pending.body.code,'MODEL_TOOL_ADAPTER_NOT_READY');
    const wrongPurpose=await h.request('/usage/v1/model/requests','POST',{operation_id:randomUUID(),service_id:h.image.id,messages:[{role:'user',content:'Synthetic'}]});assert.equal(wrongPurpose.status,400);
    assert.equal(h.calls.length,0);
    const [rows]=await h.pool.query<any[]>('SELECT COUNT(*) n FROM bz_usage_billing_requests');assert.equal(Number(rows[0].n),0);
  }finally{await h.close();}
});

for(const status of [404,503]) test(`provider HTTP ${status} persists safe outcome; repeated original recovery never regenerates`,{skip:!enabled},async()=>{
 const h=await fixture({response:()=>new Response(JSON.stringify({code:'SyntheticError',message:'DO_NOT_STORE',request_id:'synthetic-original'}),{status})});
 try{
  const input=h.input();await h.request('/usage/v1/model/tools/requests','POST',input);h.release();
  let receipt:any;
  for(let i=0;i<100;i++){receipt=(await h.request(`/usage/v1/model/requests/${input.operation_id}`)).body;if(receipt.result_state!=='pending')break;await delay(10);}
  assert.equal(receipt.result_state,status===404?'failed':'unknown');assert.equal(receipt.billing_state,status===404?'settled':'pending');
  assert.equal(receipt.error.http_status,status);assert.equal(receipt.error.retryable,false);assert.equal(receipt.response,undefined);
  assert.equal(receipt.billed_usd,status===404?0:null);assert.equal(receipt.dispatch,status===404?'rejected':'unknown');
  const replay=await h.request('/usage/v1/model/tools/requests','POST',input);assert.equal(replay.body.result_state,receipt.result_state);assert.equal(h.calls.length,1);
  const [records]=await h.pool.query<any[]>('SELECT result_json FROM bz_usage_billing_requests');assert.equal(JSON.stringify(records).includes('DO_NOT_STORE'),false);
  await h.tokens.reconcilePendingUsage();assert.equal(h.calls.length,1);
  const summary=await h.tokens.summary(h.user.session.accountId);assert.equal(summary.availableUsd,100);
  if(status===404){const cancel=await h.request(`/usage/v1/model/requests/${input.operation_id}/cancel`,'POST',{});assert.equal(cancel.body.result_state,'failed');}
 }finally{await h.close();}
});

test('late rejection after cancellation closes billing without changing cancellation or exposing response',{skip:!enabled},async()=>{
 const h=await fixture({response:()=>new Response('{}',{status:400})});try{
  const input=h.input();await h.request('/usage/v1/model/tools/requests','POST',input);
  await h.request(`/usage/v1/model/requests/${input.operation_id}/cancel`,'POST',{});h.release();
  const done=await h.settled(input.operation_id);assert.equal(done.result_state,'cancelled');assert.equal(done.billed_usd,0);assert.equal(done.response,undefined);assert.equal(h.calls.length,1);
 }finally{await h.close();}
});

test('v2 model-selected image tool uses its business account and recovers one image across renewed tickets',
  { skip: !enabled, timeout: 60_000 }, async t => {
  const modelCalls: Record<string, any>[] = [];
  const prompt = 'Draw a small blue cup';
  const toolCall = { id: 'call-blue-cup', type: 'function', function: {
    name: 'generate_image', arguments: JSON.stringify({prompt, n: 1}),
  } };
  const h = await fixture({ chat: async (_url, init) => {
    const input = JSON.parse(String(init?.body));
    modelCalls.push(input);
    const afterTool = input.messages.at(-1)?.role === 'tool';
    const message = afterTool ? {role:'assistant', content:'Your image is ready.'}
      : {role:'assistant', content:null, tool_calls:[toolCall]};
    return Response.json({id:'synthetic-completion-' + modelCalls.length, choices:[{index:0, message, finish_reason:afterTool ? 'stop' : 'tool_calls'}],
      usage:{prompt_tokens:2, completion_tokens:1, total_tokens:3}});
  } });
  try {
    const gateway = '/usage/v2/model', issuerId = 'synthetic-image-source', accountId = 'synthetic/business-account';
    const permissions = ['usage:read','accounts:grant','accounts:use','accounts:keys'] as const;
    const serviceIds = [h.service.id, h.image.id, h.pending.id, h.excluded.id];
    const source = await h.identity.createIssuer({id:issuerId, label:'Synthetic host', permissions:[...permissions], service_ids: serviceIds});
    const policy = await h.coreRequest('/admin/api/usage/issuers/' + issuerId + '/billing-policy', 'synthetic-admin', 'PUT',
      {request_key:'allow-model-tools', permissions, expected_revision:0, plan_ids:[h.plan.id], account_ids:[], service_ids:serviceIds});
    assert.equal(policy.status, 200, JSON.stringify(policy.body));
    const grant = await h.coreRequest('/usage/v2/billing/grants', source.credential!, 'POST',
      {request_key:'open', account_id:accountId, plan_id:h.plan.id});
    assert.equal(grant.status, 200, JSON.stringify(grant.body));
    await h.repository.putService({...h.service, expectedRevision:h.service.revision, config:{...h.service.config,
      clientFunctionCalling:{maxTools:1, toolChoices:['auto'], parallelToolCalls:false}}});
    async function issue(requestKey: string, actor?: string, service?: string, kind = 'tickets') {
      const receipt = await h.coreRequest('/usage/v2/model-' + kind, source.credential!, 'POST',
        {request_key:requestKey, account_id:accountId, ...(actor ? {actor_ref:actor} : {}), ...(service ? {service_id:service} : {})});
      assert.equal(receipt.status, 200, receipt.body.error);
      return {token:receipt.body.credential as string, id:receipt.body.id as string};
    }
    const actor = 'viewer-07', original = await issue('initial', actor);
    const call = (token: string, path: string, body?: unknown) => h.request(gateway + path, body === undefined ? 'GET' : 'POST', body, token);
    const caps = (await h.coreRequest('/usage/v2/capabilities','')).body.model_gateway.model_tools;
    assert.equal(caps.directory, true);
    assert.equal(caps.execution, true);
    assert.equal(caps.tools_path, gateway + '/tools');
    assert.equal(caps.requests_path, gateway + '/tools/requests');

    const dir = await call(original.token, '/tools');
    assert.equal(dir.status, 200, JSON.stringify(dir.body));
    assert.equal(dir.body.account_id, accountId);
    assert.equal(dir.body.issuer_id, issuerId);
    assert.equal(dir.body.actor_ref, actor);
    assert.equal(dir.body.user_id, null);
    assert.equal(dir.body.actor_type, 'account_credential');
    assert.deepEqual(dir.body.items.map((item: {service_id:string}) => item.service_id), [h.image.id]);
    assert.deepEqual(dir.body.unavailable_items.map((item: {service_id:string}) => item.service_id), [h.pending.id]);
    const chatDirectory = await call(original.token, '/models');
    assert.deepEqual(chatDirectory.body.items.map((item: {service_id:string}) => item.service_id), [h.service.id]);
    assert.equal(chatDirectory.body.items[0].client_function_calling.supported, true);
    const imageKey = await issue('device', undefined, h.image.id, 'keys');
    assert.equal((await call(imageKey.token, '/tools')).body.items[0].service_id, h.image.id);
    const narrow = await issue('chat-only', actor, h.service.id);
    assert.deepEqual((await call(narrow.token, '/tools')).body.items, []);
    assert.equal((await call(narrow.token, '/tools/requests', h.input())).status, 403);
    assert.equal((await call(original.token, '/tools/requests', h.input(h.excluded.id))).status, 403);
    assert.equal((await call(original.token, '/tools/requests', h.input(h.service.id))).status, 400);
    assert.equal(h.calls.length, 0);

    const entry = dir.body.items[0], declaration = { type:'function', function: {
      name:entry.tool.name, description:entry.tool.description, parameters:entry.tool.input_schema,
    } };
    const messages = [{role:'user', content:prompt}];
    const chat = {operation_id:'chat-select', service_id:h.service.id, messages, tools:[declaration], tool_choice:'auto'};
    const firstChat = await call(original.token, '/requests', chat);
    assert.equal(firstChat.status, 200, JSON.stringify(firstChat.body));
    assert.deepEqual(modelCalls[0]!.tools, [declaration]);
    const choice = JSON.parse(firstChat.body.response.body).choices[0];
    assert.equal(choice.finish_reason, 'tool_calls');
    const selected = choice.message.tool_calls[0];
    assert.equal(selected.function.name, entry.tool.name);
    assert.equal(h.calls.length, 0, 'Selecting the tool must not itself dispatch a generation');

    const input = {operation_id:'image-blue-cup-01', service_id:entry.service_id, arguments:JSON.parse(selected.function.arguments)};
    const originalPath = '/requests/' + input.operation_id;
    const submissions = await Promise.all([call(original.token,'/tools/requests',input), call(original.token,'/tools/requests',input)]);
    for (const submission of submissions) {
      assert.equal(submission.status, 202, JSON.stringify(submission.body));
      assert.equal(submission.body.result_state, 'pending');
    }
    assert.equal(h.calls.length, 1);
    assert.equal(h.calls[0]!.body.prompt, prompt);
    assert.equal((await h.coreRequest('/usage/v2/model-tickets/' + original.id, source.credential!, 'DELETE')).status, 200);
    assert.equal((await call(original.token, originalPath)).status, 401);
    const renewed = await issue('renewed', actor);
    assert.equal((await call(renewed.token, originalPath)).body.result_state, 'pending');
    for (const other of [await issue('other','other-viewer'), await issue('anonymous'), imageKey]) {
      assert.equal((await call(other.token, originalPath)).status, 404);
    }
    assert.equal((await call(narrow.token, originalPath)).status, 403);
    h.release();
    const done = await h.settled(input.operation_id, renewed.token, 'v2');
    assert.equal(done.account_id, accountId);
    assert.equal(done.actor_ref, actor);
    assert.equal(done.issuer_id, issuerId);
    assert.equal(done.user_id, null);
    assert.equal(done.actor_type, 'account_credential');
    assert.equal(done.service_id, entry.service_id);
    assert.equal(done.response.outputs[0].type, 'image');
    assert.equal(done.raw_usage.outputImageCount, 1);
    assert.equal(done.billed_usd, 0.3);
    const replay = await call(renewed.token, '/tools/requests', input);
    assert.equal(replay.status, 200);
    assert.deepEqual(replay.body, done);
    const conflict = await call(renewed.token, '/tools/requests', {...input, arguments:{prompt:'Different image'}});
    assert.equal(conflict.status, 409);
    assert.equal(conflict.body.code, 'USAGE_IDEMPOTENCY_CONFLICT');

    const delivery = {role:'tool', tool_call_id:selected.id, content:JSON.stringify(done.response.outputs)};
    const followup = await call(renewed.token, '/requests', {...chat, operation_id:'chat-deliver', messages:[...messages,choice.message,delivery]});
    assert.equal(followup.status, 200, JSON.stringify(followup.body));
    assert.equal(JSON.parse(followup.body.response.body).choices[0].finish_reason, 'stop');
    assert.deepEqual(modelCalls[1]!.messages.at(-1), delivery);
    assert.equal(h.calls.length, 1);
    const [entries] = await h.pool.query<RowDataPacket[]>(
      'SELECT l.billed_usd, l.grant_id, r.user_id, r.actor_type FROM bz_usage_billing_ledger l JOIN bz_usage_billing_requests r ON r.id=l.request_id '
      + 'JOIN bz_usage_external_accounts x ON x.account_id=l.account_id WHERE x.issuer_id=? AND x.account_ref=? AND r.operation_id=? AND r.service_id=?',
      [issuerId, accountId, input.operation_id, h.image.id]);
    assert.equal(entries.length, 1);
    assert.equal(Number(entries[0]!.billed_usd), done.billed_usd);
    assert.equal(entries[0]!.grant_id, grant.body.grant.id);
    assert.equal(entries[0]!.user_id, null);
    assert.equal(entries[0]!.actor_type, 'account_credential');

    const disposable = await issue('before-dispatch', actor);
    const dispatch = h.tokens.commitDispatch.bind(h.tokens);
    h.tokens.commitDispatch = async (id, session) => {
      const revoked = await h.coreRequest('/usage/v2/model-tickets/' + disposable.id, source.credential!, 'DELETE');
      assert.equal(revoked.status, 200);
      return dispatch(id, session);
    };
    try {
      const denied = await call(disposable.token,'/tools/requests',{...input, operation_id:'revoked-image'});
      assert.equal(denied.status, 401, JSON.stringify(denied.body));
      assert.equal(h.calls.length, 1);
    } finally { h.tokens.commitDispatch = dispatch; }

    t.diagnostic(JSON.stringify({fixture:'synthetic-v2-image-receipt', account_id:done.account_id, issuer_id:done.issuer_id,
      actor_ref:done.actor_ref, actor_type:done.actor_type, user_id:done.user_id, operation_id:done.operation_id, service_id:done.service_id,
      tool:entry.tool.name, tool_call_id:selected.id, submission_status:submissions[0]!.status, initial_result_state:submissions[0]!.body.result_state,
      lookup_after_renewal:done.result_state, billing_state:done.billing_state, billed_usd:done.billed_usd, output:done.response.outputs[0],
      same_input_replay_http:replay.status, different_input_http:conflict.status, different_input_code:conflict.body.code,
      supplier_image_calls:h.calls.length, image_ledger_rows:entries.length, final_chat_round:JSON.parse(followup.body.response.body).choices[0].finish_reason}));
  } finally { await h.close(); }
});
