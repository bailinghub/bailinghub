import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createUsageTestHarness } from '../modules/usage/test-harness';
import { authenticateChatBilling } from './chat-billing';
import type { ChatEntry } from '../core/contracts/types';
import type { ConfigStoreContract } from '../infrastructure/config/configstore';
import type { UsageSessionContext } from '../modules/usage/identity';

test('both PHP packages bind the existing personal or named account to the entry without a browser usage credential', {
  skip: process.env.BAILING_USAGE_TEST_MYSQL !== '1',
}, async () => {
  const h = await createUsageTestHarness();
  try {
    const first = await h.seedUser({ grant: false }), other = await h.seedUser({ grant: false });
    const session: UsageSessionContext = first.actor;
    const entry: ChatEntry = { entry_key: 'pub_sdkbilling', name: 'Fixture', route_key: 'chat', allowed_origins: [], rate_limit_per_min: 5,
      enabled: true, ticket_client: 'fixture', billing: { mode: 'usage_plan', account_kind: 'personal', service_id: session.serviceId, issuer_id: session.issuerId } };
    const config = { usage: h.repository, clients: { get: async () => ({ enabled: true, token: 'fixture-signing-key' }) } } as unknown as ConfigStoreContract;
    const sign = (sdk: string, actor: UsageSessionContext) => execFileSync('php', ['-r',
      'require $argv[1]; $s=json_decode(stream_get_contents(STDIN),true); echo \\Bailing\\Connect\\Ticket::signBilling("fixture-signing-key","employee",$argv[2],$s);',
      'sdk/' + sdk + '/src/Ticket.php', entry.entry_key], { input: JSON.stringify(actor), encoding: 'utf8' });
    for (const sdk of ['php', 'php7']) {
      const ticket = sign(sdk, session);
      const decoded = JSON.parse(Buffer.from(ticket.split('.')[1]!, 'base64url').toString());
      assert.deepEqual(Object.keys(decoded.billing).sort(), ['account_id','issuer_id','session_id','user_id']);
      assert.equal((await authenticateChatBilling(config, entry, ticket)).actor.userId, session.userId);
      assert.ok(entry.billing?.mode === 'usage_plan');
      const fixed: ChatEntry = { ...entry, billing: { ...entry.billing!, account_id: session.accountId } };
      assert.equal((await authenticateChatBilling(config, fixed, ticket)).actor.accountId, session.accountId);
      await assert.rejects(authenticateChatBilling(config, fixed, sign(sdk, other.actor)), { code: 'CHAT_BILLING_SCOPE_MISMATCH' });
      await assert.rejects(authenticateChatBilling(config, { ...entry, billing: { ...entry.billing!, account_kind: 'organization' } }, ticket),
        { code: 'CHAT_BILLING_SCOPE_MISMATCH' });
      await assert.rejects(authenticateChatBilling(config, { ...entry, entry_key: 'pub_otherentry' }, ticket), { code: 'CHAT_BILLING_TICKET_INVALID' });
    }
  } finally { await h.close(); }
});
