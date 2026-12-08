// Uses an isolated MySQL schema and synthetic provider. Never reads deployment config.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { llmAdapter } from '../../adapters/targets/llm';
import type { AdapterContext } from '../../core/targets/adapter';
import { createUsageTestHarness } from './test-harness';
import { createChatBillingModel, type ChatModelReceipt } from './chat-model';
import type { UsageSessionContext } from './identity';

const enabled = process.env.BAILING_USAGE_TEST_MYSQL === '1';

test('billed chat uses shared account, distinct staff and model rounds, replays the original, fences revoked or depleted accounts', { skip: !enabled }, async t => {
  const h = await createUsageTestHarness();
  try {
    const owner = await h.seedUser({ grant: false });
    const account = await h.repository.createAccount({ requestId: randomUUID(), sourceOwner: 'hub', sourceId: 'example-shop',
      kind: 'organization', label: 'Synthetic shop', userId: owner.actor.userId });
    const issuer = await h.identity.createIssuer({ id: 'shop-test', label: 'Synthetic POS', permissions: ['identity:exchange'],
      account_ids: [account.id], service_ids: [h.service.id] });
    async function employee(subject: string) {
      const base = { tenant: 'shop', subject, service_id: h.service.id };
      const personal = await h.identity.exchange(issuer.credential!, { ...base, request_key: randomUUID() });
      await h.repository.setMembership({ requestId: randomUUID(), accountId: account.id, userId: personal.session.userId,
        state: 'active', expectedRevision: 0, actor: 'hub' });
      return h.identity.exchange(issuer.credential!, { ...base, request_key: randomUUID(), account_id: account.id, model_access: 'token_gateway' });
    }
    const a = await employee('staff-a'), b = await employee('staff-b');
    const plan = await h.tokens.putPlan({ id: 'shop-plan', label: 'Synthetic plan', expected_revision: 0,
      config: { mode: 'credits', serviceIds: [h.service.id], priceUsd: 75, multiplier: 1, duration: { unit: 'month', count: 1 } } });
    await h.tokens.grant(account.id, { request_key: randomUUID(), plan_id: plan.id, expected_revision: 0 });
    let calls = 0;
    const requests: Record<string, unknown>[] = [];
    const cfg = { llmCredentials: { synthetic: { base_url: 'http://127.0.0.1:1/v1', api_key: 'fixture-only' } } };
    const fetcher: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      requests.push(body);
      const tool = body.tools && !body.messages.some((msg: { role: string }) => msg.role === 'tool');
      return Response.json({ id: `fixture-${++calls}`, choices: [{ finish_reason: tool ? 'tool_calls' : 'stop', message: tool
        ? { role: 'assistant', content: null, tool_calls: [{ type: 'function', id: 'fixture-call', function: { name: 'lookup', arguments: '{}' } }] }
        : { role: 'assistant', content: 'Synthetic answer' } }], usage: { prompt_tokens: 20, completion_tokens: 5 } });
    };
    const receipts: ChatModelReceipt[] = [];
    const job = (job_id: string) => ({ job_id, thread_id: 17, created_at: '2026-01-01T00:00:00Z' });
    function model(actor: UsageSessionContext, jobId: string) {
      return createChatBillingModel({ cfg, usage: h.repository, fetcher }, { actor, service_id: h.service.id }, job(jobId),
        receipt => receipts.push(receipt));
    }
    const ctx: AdapterContext = {
      requestId: 'fixture-turn-a', input: 'Synthetic lookup', metadata: {}, source: 'chat:fixture', route: null, targetConfig: {},
      session: { sessionId: 'chat-session', isContinue: false }, profileName: 'fixture', projectPath: null,
      cfg: { llmCredentials: {} } as AdapterContext['cfg'], chatBilling: model(a.session, 'fixture-turn-a'),
      tools: { llmTools: [{ type: 'function', function: { name: 'lookup', description: 'Lookup',
        parameters: { type: 'object', properties: {} } } }], maxCalls: 1, progressive: false, retrievalMode: false, catalog: [],
        async lookup() { return []; }, async invoke() { return { ok: true, status: 200, text: 'Synthetic tool result' }; }, executionUncertainty() { return null; } },
    };
    assert.equal((await llmAdapter.run(ctx)).output.text, 'Synthetic answer');
    assert.equal(calls, 2);
    const first = requests[0] as { messages: Record<string, unknown>[]; tools: Record<string, unknown>[] };
    await model(a.session, 'fixture-turn-a').complete({ messages: first.messages, tools: first.tools });
    assert.equal(calls, 2);
    const content = { messages: [{ role: 'user', content: 'Synthetic question' }] };
    const altered = { ...b.session, accountId: owner.accountId };
    await assert.rejects(model(altered, 'foreign-turn').complete(content), { code: 'USAGE_ACCOUNT_FORBIDDEN' });
    await model(b.session, 'fixture-turn-b').complete(content);
    await assert.rejects(model(b.session, 'depleted-turn').complete(content), { code: 'ALLOWANCE_INSUFFICIENT' });
    await h.repository.setMembership({ requestId: randomUUID(), accountId: account.id, userId: a.session.userId,
      state: 'revoked', expectedRevision: 1, actor: 'hub' });
    await assert.rejects(model(a.session, 'fixture-turn-a').complete({ messages: first.messages, tools: first.tools }), { code: 'USAGE_ACCOUNT_FORBIDDEN' });
    assert.equal(calls, 3);
    assert.equal((await h.tokens.summary(account.id)).consumedUsd, 75);
    assert.deepEqual(receipts.map(r => r.operation_id), ['chat:fixture-turn-a:1', 'chat:fixture-turn-a:2', 'chat:fixture-turn-a:1', 'chat:fixture-turn-b:1']);
    for (const r of receipts) {
      assert.equal(r.account_id, account.id);
      assert.equal(r.billing_state, 'settled');
      assert.equal(r.user_id, r.operation_id.includes('turn-b') ? b.session.userId : a.session.userId);
    }
    t.diagnostic(JSON.stringify(receipts.filter((_, i) => i !== 2).map(r => ({ ...r, user_id: r.user_id === b.session.userId ? 'fixture-staff-b' : 'fixture-staff-a', account_id: 'fixture-shop' }))));
  } finally {
    await h.close();
  }
});
