// Tests the shipped PHP clients over a real loopback connection. Access-policy and billing enforcement are tested against Core separately.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const issuer = 'bhu_i_' + 'i'.repeat(43), direct = 'bhu_k_' + 'k'.repeat(43), short = 'bhu_o_' + 's'.repeat(43);
const exchange = { account_id: 'org-a', service_id: 'service-a', request_key: 'exchange-a' };
const commands = [], captures = [], violations = [];
let permitFinish;
const server = createServer(async (req, res) => {
  const json = (data, status = 200) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(data)); };
  let raw = ''; for await (const chunk of req) raw += chunk;
  const body = raw ? JSON.parse(raw) : null;
  if (req.url.startsWith('/usage/v1/organization-sessions/')) {
    if (req.headers.authorization !== 'Bearer ' + issuer) violations.push('wrong exchange credential');
    if (req.url.endsWith('/revoke')) { commands.push(body); return json({ revoked: true }); }
    const session = { actorType:'organization_service', principalId:'principal-a', userId:null, issuerId:'issuer-a',
      sessionId:'session-a', accountId:body.account_id, serviceId:body.service_id, modelAccess:'token_gateway', expiresAt:Date.now() + 300000 };
    if (body.request_key === 'wrong-account') session.accountId = 'unknown';
    return json({ schema:'bailing.organization-session.v1', credential:short, session });
  }
  if (![short, direct].some((v) => req.headers.authorization === 'Bearer ' + v)) violations.push('wrong model credential');
  captures.push({ path:req.url, method:req.method, body });
  if (req.url.endsWith('/models')) return json({ schema:'bailing.model-models.v1', items:[{ service_id:'chat-a' }] });
  const id = body?.operation_id ?? decodeURIComponent(req.url.split('/').at(-1));
  const receipt = { operation_id:id, user_id:null, account_id:'org-a', actor_type:'organization_service', result_state:'complete', billing_state:'settled' };
  if (id === 'denied') return json({ code:'SERVICE_NOT_ENTITLED', feedback:{ dispatch:'not_dispatched' } }, 403);
  if (id === 'broken') { res.writeHead(302, { location:'/should-not-follow' }); return res.end(); }
  if (id === 'wrong-op') return json({ ...receipt, operation_id:'unexpected-op' });
  if (req.url.endsWith('/stream')) {
    res.writeHead(200, { 'content-type':'text/event-stream; charset=utf-8' });
    const packet = (seq, type, extra = {}) => res.write('data: ' + JSON.stringify({schema:'bailing.model-stream.v1', operation_id:id, seq, type, ...extra}) + '\n\n');
    // Real Core flushes admission before the model starts. A later tiny provider
    // packet must reach PHP even while the upstream is waiting for the consumer.
    res.flushHeaders();
    packet(1,'started');
    if (id === 'incremental') await new Promise(r => setTimeout(r, 30));
    packet(2,'provider',{provider:{ delta:'合成示例' }});
    if (id === 'cutoff') return res.end();
    if (id === 'incremental') await new Promise((r) => {
      const timer = setTimeout(() => { violations.push('stream callback was not incremental'); r(); }, 2000);
      permitFinish = () => { clearTimeout(timer); r(); };
    });
    packet(3,'operation',{operation:receipt}); return res.end();
  }
  return json(receipt);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base_url = 'http://127.0.0.1:' + server.address().port;

function php(sdk, args, input, env = {}, onChunk) {
  return new Promise((resolveChild, reject) => {
    const proc = spawn(process.env[sdk === 'php7' ? 'BAILING_SDK_PHP7_BINARY' : 'BAILING_SDK_PHP_BINARY'] || 'php', args,
      { cwd:root, env:{ ...process.env, ...env } });
    const timeout = setTimeout(() => proc.kill(), 12000);
    let stdout = '', stderr = '';
    proc.stdout.on('data', (s) => { stdout += s; if (onChunk) onChunk(stdout); });
    proc.stderr.on('data', (s) => { stderr += s; });
    proc.once('error', reject);
    proc.once('close', (status) => { clearTimeout(timeout); resolveChild({stdout, stderr, status}); });
    proc.stdin.end(input ? JSON.stringify(input) : '');
  });
}
try {
  for (const file of ['UsageClient.php','UsageClientException.php','UsageModelClient.php']) {
    assert.equal(await readFile(resolve(root,'sdk/php/src/',file),'utf8'), await readFile(resolve(root,'sdk/php7/src/',file),'utf8'));
  }
  for (const sdk of ['php7','php']) {
    async function fixture(fields, exit = 0) {
      const result = await php(sdk,['sdk/php7/tests/organization-model-core-http.php'], {sdk, base_url, issuer_token:issuer, exchange, ...fields});
      assert.equal(result.status, exit, result.stderr);
      assert.ok(![issuer,direct,short].some((v) => result.stdout.includes(v) || result.stderr.includes(v)));
      return exit === 0 ? JSON.parse(result.stdout) : null;
    }
    function input(id) { return { operation_id:id, service_id:'chat-a', messages:[{ role:'user', content:'Synthetic question.' }] }; }
    const catalog = await fixture({action:'models'});
    assert.equal(catalog.session.actorType,'organization_service'); assert.equal(catalog.data.items[0].service_id,'chat-a');
    assert.equal((await fixture({action:'models', model_key:direct})).session,null);
    assert.equal((await fixture({action:'request', model_key:direct, input:input('direct')})).data.operation_id,'direct');
    assert.equal((await fixture({action:'request', input:input('ordinary')})).data.user_id,null);
    const stream = await fixture({action:'stream', input:input('streamed')});
    assert.deepEqual(stream.event_types,['started','provider','operation']); assert.equal(stream.data.operation_id,'streamed');
    assert.equal((await fixture({action:'stream', input:input('cutoff')})).code,'USAGE_STREAM_INTERRUPTED');
    const count = captures.length;
    assert.equal((await fixture({action:'result', model_key:direct, operation_id:'cutoff'})).data.operation_id,'cutoff');
    assert.deepEqual(captures.slice(count),[{path:'/usage/v1/model/requests/cutoff',method:'GET',body:null}]);
    assert.equal((await fixture({action:'revoke',session_id:'prior-session'})).data.revoked,true);
    assert.deepEqual(commands.at(-1),{session_id:'prior-session',account_id:'org-a',service_id:'service-a'});
    const denied = await fixture({action:'request',input:input('denied')});
    assert.equal(denied.code,'SERVICE_NOT_ENTITLED'); assert.equal(denied.outcome,'rejected');
    assert.equal((await fixture({action:'request',input:input('wrong-op')})).code,'USAGE_RESPONSE_INVALID');
    assert.equal((await fixture({action:'request',input:input('broken')})).status,302);
    assert.equal((await fixture({action:'exchange',exchange:{...exchange, request_key:'wrong-account'}})).code,'USAGE_RESPONSE_INVALID');
    await fixture({action:'models',model_key:issuer},2);
    await fixture({action:'models',issuer_token:direct},2);
    await fixture({action:'exchange',exchange:{...exchange,subject:'unexpected'}},2);
    const output = await php(sdk,[`sdk/${sdk}/examples/organization-model.php`,'stream'],input('incremental'),
      { BAILING_MODEL_KEY:direct, BAILING_HUB_URL:base_url }, (s) => { if (s.includes('合成示例') && permitFinish) permitFinish(); });
    assert.equal(output.status,0,output.stderr);
    assert.ok(output.stdout.split('\n').find((line) => line.includes('"billing_state":"settled"')));
    assert.ok(!captures.some((r) => r.path === '/should-not-follow'));
    console.log('PASS',sdk,'organization exchange, revoke, direct key, catalog, incremental SSE, error boundaries and original-ID recovery');
  }
  assert.deepEqual(violations,[]);
} finally { await new Promise((r) => server.close(r)); }
