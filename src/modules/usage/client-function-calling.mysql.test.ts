import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import type { RowDataPacket } from 'mysql2/promise';
import { createUsageTestHarness } from './test-harness';

type Json = Record<string, any>;
type Harness = Awaited<ReturnType<typeof createUsageTestHarness>>;
const base = '/usage/v1/model';
const enabled = process.env.BAILING_USAGE_TEST_MYSQL === '1';
const literal = '<｜DSML｜function_calls>quoted in ordinary text</｜DSML｜function_calls>';
const usage = { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 };

function declaration(name: string) {
  return { type: 'function', function: { name, description: 'Read a client-generated sample code.',
    parameters: { type: 'object', properties: { label: { type: 'string' } }, required: ['label'], additionalProperties: false } } };
}

async function startProvider() {
  const bodies: Json[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body: Json = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    bodies.push(body);
    const id = 'completion-' + randomUUID();
    const outputs = body.messages.filter((message: Json) => message.role === 'tool');
    const text: string|null = outputs.length ? outputs.map((m: Json) => m.content).join(' ') : body.tool_choice === 'none' ? literal : null;
    const calls = text === null ? body.tools.slice(0, body.parallel_tool_calls ? 2 : 1).map((tool: Json, i: number) => ({
      id: 'call-' + randomUUID(), index: i, type: 'function', function: { name: tool.function.name, arguments: JSON.stringify({ label: 'sample-' + i }) },
    })) : [];
    const finish = calls.length ? 'tool_calls' : 'stop';
    if (!body.stream) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id, object: 'chat.completion', model: body.model, choices: [{ index: 0,
        message: { role: 'assistant', content: text, ...(calls.length ? { tool_calls: calls } : {}) }, finish_reason: finish }], usage }));
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const emit = (delta: Json, finish_reason: string|null = null) => res.write('data: ' + JSON.stringify({
      id, object: 'chat.completion.chunk', model: body.model, choices: [{ index: 0, delta, finish_reason }],
    }) + '\n\n');
    emit({ role: 'assistant' });
    calls.forEach((call: Json, index: number) => emit({ tool_calls: [{ index, id: call.id, type: 'function',
      function: { name: call.function.name, arguments: call.function.arguments.slice(0, 8) } }] }));
    // Interleave continuation deltas in reverse order; only their indexes identify the calls.
    for (let i = calls.length - 1; i >= 0; i--) {
      emit({ tool_calls: [{ index: i, function: { arguments: calls[i].function.arguments.slice(8) } }] });
    }
    if (text !== null) emit({ content: text });
    emit({}, finish);
    res.end('data: ' + JSON.stringify({ id, choices: [], usage }) + '\n\ndata: [DONE]\n\n');
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { bodies, url: 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/v1',
    close() { server.close(); server.closeAllConnections(); } };
}

async function createOrganizationKey(h: Harness, serviceIds: string[]) {
  const member = await h.seedUser({ grant: false });
  const org = await h.repository.createAccount({ kind: 'organization', label: 'Function fixture', userId: member.actor.userId,
    requestId: randomUUID(), sourceOwner: 'hub', sourceId: 'function-fixture' });
  const source = await h.identity.createIssuer({ id: 'function-fixture', label: 'Function fixture', permissions: [],
    service_ids: [h.service.id], account_ids: [org.id] });
  const plan = await h.tokens.putPlan({ id: 'fixture-functions', label: 'Fixture', expected_revision: 0,
    config: { mode: 'credits', serviceIds, priceUsd: 1000, multiplier: 1, duration: { unit: 'month', count: 1 } } });
  await h.tokens.grant(org.id, { plan_id: plan.id, expected_revision: 0, request_key: randomUUID() });
  const path = '/admin/api/usage/issuers/' + source.issuer.id + '/organization-service-grants/' + org.id + '/' + h.service.id;
  assert.equal((await h.request(path, 'synthetic-admin', 'PUT', { request_key: randomUUID(), expected_revision: 0, enabled: true })).status, 200);
  const key = await h.request(path + '/model-key', 'synthetic-admin', 'PUT', { request_key: randomUUID(), expected_revision: 0, action: 'issue' });
  assert.equal(key.status, 200);
  return { org: org.id, token: key.body.credential as string };
}

function dataFrames(raw: string): Json[] {
  return raw.split('\n').filter(line => line.startsWith('data: ') && line !== 'data: [DONE]').map(line => JSON.parse(line.slice(6)));
}

async function invoke(h: Harness, token: string, input: Json, streaming: boolean) {
  if (!streaming) {
    const result = await h.request(base + '/requests', token, 'POST', input);
    assert.equal(result.status, 200, JSON.stringify(result.body));
    return { operation: result.body, providerPackets: [] as Json[] };
  }
  const response = await fetch(h.baseUrl + base + '/requests/stream', { method: 'POST',
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: JSON.stringify(input) });
  const frames = dataFrames(await response.text());
  assert.equal(response.status, 200);
  const operation: Json = frames.find(f => f.type === 'operation')!.operation;
  const providerPackets = frames.filter(f => f.type === 'provider').map(f => f.provider);
  if (providerPackets.length) assert.equal(providerPackets.map(p => p.data).join(''), operation.response.body);
  return { operation, providerPackets };
}

function decodeChoice(operation: Json, streaming: boolean): { message: Json; finish: string; fragments: number[] } {
  if (!streaming) {
    const choice = JSON.parse(operation.response.body).choices[0];
    return { message: choice.message, finish: choice.finish_reason, fragments: [] };
  }
  const calls: Json[] = [], fragments: number[] = [];
  let text = '', finish = '';
  assert.ok(operation.response.body.endsWith('data: [DONE]\n\n'));
  for (const frame of dataFrames(operation.response.body)) {
    for (const choice of frame.choices) {
      assert.equal(choice.index, 0);
      text += choice.delta.content ?? '';
      finish = choice.finish_reason ?? finish;
      for (const delta of choice.delta.tool_calls ?? []) {
        const i = delta.index;
        if (delta.id) calls[i] = { id: delta.id, type: delta.type, function: { name: delta.function.name, arguments: '' } };
        calls[i]!.function.arguments += delta.function.arguments;
        fragments[i] = (fragments[i] ?? 0) + 1;
      }
    }
  }
  return { message: { role: 'assistant', content: text || null, ...(calls.length ? { tool_calls: calls } : {}) }, finish, fragments };
}

test('organization Key supports client-defined functions, coherent streaming, next-round history and exact billing replay', {
  skip: !enabled, timeout: 60000,
}, async t => {
  const h = await createUsageTestHarness(), provider = await startProvider();
  try {
    h.cfg.llmCredentials.synthetic.base_url = provider.url;
    const policy = { maxTools: 2, toolChoices: ['auto', 'none', 'required', 'named'] as ('auto'|'none'|'required'|'named')[], parallelToolCalls: true };
    const service = await h.repository.putService({ ...h.service, expectedRevision: h.service.revision,
      config: { ...h.service.config, clientFunctionCalling: policy } });
    const limited = await h.repository.putService({ id: 'limited', label: 'Limited', expectedRevision: 0,
      config: { ...h.service.config, clientFunctionCalling: { maxTools: 1, toolChoices: ['auto'], parallelToolCalls: false } } });
    const { org, token } = await createOrganizationKey(h, [service.id, limited.id]);
    const directory = (await h.request(base + '/models', token)).body;
    assert.equal(directory.actor_type, 'organization_service');
    const capability = directory.items.find((d: Json) => d.service_id === service.id);
    assert.equal(capability.max_tools, 2);
    assert.deepEqual([...capability.client_function_calling.tool_choice_modes].sort(), [...policy.toolChoices].sort());
    assert.equal(capability.client_function_calling.parallel_tool_calls, true);
    assert.equal(capability.client_function_calling.supported, true);
    const limit = directory.items.find((d: Json) => d.service_id === limited.id);
    assert.equal(limit.max_tools, 1);
    assert.deepEqual(limit.client_function_calling.tool_choice_modes, ['auto']);
    assert.equal(limit.client_function_calling.parallel_tool_calls, false);
    assert.equal(limit.provider_options.includes('parallel_tool_calls'), false);

    const tools = [declaration('read_' + randomUUID().replaceAll('-', '')), declaration('lookup_' + randomUUID().replaceAll('-', ''))];
    const messages = [{ role: 'user', content: 'Return the sample code from the client.' }];
    const named = { type: 'function', function: { name: tools[0]!.function.name } };
    const receipts: Json[] = [];
    let originalWithCalls: Json | undefined;
    for (const streaming of [false, true]) {
      const mode = streaming ? 'sse' : 'json';
      const choice = streaming ? 'required' : named;
      const input = { operation_id: mode + '-first', service_id: service.id, messages, tools, tool_choice: choice,
        provider_options: { parallel_tool_calls: streaming } };
      if (!streaming) originalWithCalls = input;
      const first = await invoke(h, token, input, streaming);
      if (streaming) assert.ok(first.providerPackets.length);
      const firstChoice = decodeChoice(first.operation, streaming);
      assert.deepEqual(provider.bodies.at(-1)!.tools, tools);
      assert.deepEqual(provider.bodies.at(-1)!.tool_choice, choice);
      assert.equal(provider.bodies.at(-1)!.parallel_tool_calls, streaming);
      assert.equal(firstChoice.finish, 'tool_calls'); assert.equal(firstChoice.message.content, null);
      const calls: Json[] = firstChoice.message.tool_calls;
      assert.equal(calls.length, streaming ? 2 : 1);
      assert.equal(new Set(calls.map(call => call.id)).size, calls.length);
      for (const [i, call] of calls.entries()) {
        assert.equal(call.type, 'function'); assert.equal(call.function.name, tools[i]!.function.name);
        assert.deepEqual(JSON.parse(call.function.arguments), { label: 'sample-' + i });
        if (streaming) assert.equal(firstChoice.fragments[i], 2);
      }
      const outputs = [...calls].reverse().map(call => ({ role: 'tool', tool_call_id: call.id, content: randomUUID() }));
      const nextHistory = [...messages, firstChoice.message, ...outputs];
      const next = { ...input, operation_id: mode + '-next', messages: nextHistory, tool_choice: 'auto' };
      const second = await invoke(h, token, next, streaming);
      const wireCalls = calls.map(call => ({ id: call.id, type: call.type, function: call.function }));
      assert.deepEqual(provider.bodies.at(-1)!.messages, [...messages, { ...firstChoice.message, tool_calls: wireCalls }, ...outputs]);
      if (!streaming) assert.equal(calls[0]!.index, 0);
      const final = decodeChoice(second.operation, streaming);
      assert.equal(final.finish, 'stop'); assert.equal(final.message.content, outputs.map(o => o.content).join(' '));
      const dispatches = provider.bodies.length;
      for (const [original, sent] of [[input, first], [next, second]] as const) {
        const replay = await invoke(h, token, original, streaming);
        assert.equal(replay.operation.operation_id, original.operation_id);
        assert.deepEqual(replay.operation.response, sent.operation.response);
        assert.equal(replay.providerPackets.length, 0);
        await h.tokens.drainSettlements();
        const stored = (await h.request(base + '/requests/' + original.operation_id, token)).body;
        assert.equal(stored.billing_state, 'settled'); assert.equal(stored.billed_usd, 6);
        assert.equal(stored.actor_type, 'organization_service'); assert.equal(stored.account_id, org); assert.equal(stored.user_id, null);
        receipts.push({ operation_id: original.operation_id, service_id: stored.service_id, actor_type: stored.actor_type,
          account: 'synthetic-organization', user_id: stored.user_id, billing_state: stored.billing_state, billed_usd: stored.billed_usd,
          replay_identical: true, mode, finish_reason: original === input ? firstChoice.finish : final.finish,
          ...(original === input ? { call_ids: calls.map(c => c.id), function_names: calls.map(c => c.function.name), argument_fragments: firstChoice.fragments }
            : { replayed_call_ids: outputs.map(o => o.tool_call_id), returned_codes: outputs.map(o => o.content) }) });
      }
      const conflict = await h.request(base + '/requests', token, 'POST', { ...input, tool_choice: 'none' });
      assert.equal(conflict.status, 409); assert.equal(conflict.body.error, 'USAGE_IDEMPOTENCY_CONFLICT');
      assert.equal(provider.bodies.length, dispatches);
    }

    const none = { operation_id: 'literal-marker', service_id: service.id, messages, tools, tool_choice: 'none' };
    const plain = decodeChoice((await invoke(h, token, none, false)).operation, false);
    assert.equal(plain.message.content, literal); assert.equal(plain.finish, 'stop'); assert.equal(plain.message.tool_calls, undefined);
    const countBefore = provider.bodies.length;
    for (const unsupported of [{ tools }, { tools: [tools[0]], tool_choice: 'required' }, { tools: [tools[0]], tool_choice: named },
      { tools: [tools[0]], provider_options: { parallel_tool_calls: true } }, { tools: [tools[0]], provider_options: { parallel_tool_calls: false } }]) {
      const rejected = await h.request(base + '/requests', token, 'POST', { service_id: limited.id, operation_id: randomUUID(), messages, ...unsupported });
      assert.equal(rejected.status, 400); assert.equal(rejected.body.error, 'USAGE_UNSUPPORTED_INPUT');
    }
    assert.equal((await h.request(base + '/tools', token)).status, 403);
    assert.equal((await h.request(base + '/tools/requests', token, 'POST', { operation_id: randomUUID(), service_id: limited.id, arguments: {} })).status, 403);
    assert.equal(provider.bodies.length, countBefore);

    // Later capability edits govern new requests; a paid original operation remains recoverable.
    await h.repository.putService({ id: service.id, label: service.label, expectedRevision: service.revision, config: h.service.config });
    assert.ok(originalWithCalls);
    const afterChange = await invoke(h, token, originalWithCalls, false);
    assert.deepEqual(decodeChoice(afterChange.operation, false).message.tool_calls.map((c: Json) => c.id), receipts[0]!.call_ids);
    const fresh = await h.request(base + '/requests', token, 'POST', { ...originalWithCalls, operation_id: 'new-after-disable' });
    assert.equal(fresh.status, 403); assert.equal(fresh.body.error, 'USAGE_FORBIDDEN');
    await h.tokens.drainSettlements();
    const [requests] = await h.pool.query<RowDataPacket[]>('SELECT COUNT(*) AS n FROM bz_usage_billing_requests');
    assert.equal(Number(requests[0]!.n), 5);
    const [ledger] = await h.pool.query<RowDataPacket[]>('SELECT account_id, COUNT(*) AS n FROM bz_usage_billing_ledger GROUP BY account_id');
    assert.equal(ledger.length, 1); assert.equal(ledger[0]!.account_id, org); assert.equal(Number(ledger[0]!.n), 5);
    assert.equal(provider.bodies.length, 5);
    t.diagnostic('client_function_receipt ' + JSON.stringify({ catalog: capability.client_function_calling, receipts,
      provider_dispatches: provider.bodies.length, organization_ledger_rows: 5, personal_charges: 0,
      rejected_before_dispatch: 6, durable_requests: 5, denied_platform_endpoints: 2, literal_preserved: true,
      replay_after_capability_change: true }));
  } finally { provider.close(); await h.close(); }
});
