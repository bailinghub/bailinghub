import test from 'node:test';
import assert from 'node:assert/strict';
import { parseChatEntryBilling } from './chat-entry-billing';
import { prepareChatEntryConfig } from './config-models';
import { rowChatEntry } from './config-codec';

const policy = { mode: 'usage_plan', issuer_id: 'host', service_id: 'model', account_kind: 'organization' };
const binding = { organization_id: '业务:One 🚩', account_id: 'account.1' };

test('billing settings survive mysql JSON formats and preserve opaque, case-sensitive organization IDs', () => {
  const value = { ...policy, organization_bindings: [binding, { ...binding, organization_id: '业务:one 🚩' }] };
  assert.deepEqual(parseChatEntryBilling(value), value);
  assert.deepEqual(rowChatEntry({ billing: value }).billing, value);
  assert.deepEqual(rowChatEntry({ billing: JSON.stringify(value) }).billing, value);
  assert.equal(rowChatEntry({ billing: null }).billing, undefined);
  assert.equal(rowChatEntry({}).billing, undefined);
  assert.throws(() => rowChatEntry({ billing: '{}' }));
});

test('invalid policies cannot silently switch to unbilled, map duplicate organizations, or change account kind', async () => {
  const deps = { routeExists: async () => true, entryExists: async () => false, clientExists: async () => true,
    bucketExists: async () => true, validateBilling: async () => undefined };
  const input = { name: 'Support', route_key: 'chat.main', allowed_origins: [], ticket_client: 'host' };
  for (const billing of [false, 0, '', {}, { ...policy, mode: 'other' }, { ...policy, service_id: undefined },
    { ...policy, organization_bindings: [] }, { ...policy, account_id: 'x', organization_bindings: [binding] }, { ...policy, account_kind: 'personal', organization_bindings: [] },
    { ...policy, organization_bindings: Array(101).fill(binding) }, { ...policy, organization_bindings: [binding, binding] },
    { ...policy, organization_bindings: [{ ...binding, organization_id: 'a\nb' }] },
    { ...policy, organization_bindings: [{ ...binding, organization_id: '🚩'.repeat(129) }] },
    { ...policy, organization_bindings: [{ ...binding, tenant: 'extra' }] }]) {
    assert.equal((await prepareChatEntryConfig({ ...input, billing }, deps)).ok, false);
  }
  assert.equal((await prepareChatEntryConfig({ ...input, ticket_client: '', billing: policy }, deps)).ok, false);
  assert.equal((await prepareChatEntryConfig({ ...input, billing: policy }, { ...deps, validateBilling: undefined })).ok, false);
  assert.equal((await prepareChatEntryConfig({ ...input, billing: policy }, deps)).ok, true);
  for (const billing of [null, undefined]) assert.equal((await prepareChatEntryConfig({ ...input, billing }, deps)).ok, true);
});

test('account mode preserves the exact source-owned payer and accepts no account-kind or mapping policy', () => {
  const base = { mode: 'account_plan', issuer_id: 'host', service_id: 'model' };
  const fixed = { ...base, account_id: 'A/🚩:003' };
  assert.deepEqual(parseChatEntryBilling(base), base);
  assert.deepEqual(rowChatEntry({billing: JSON.stringify(fixed)}).billing, fixed);
  for (const invalid of [{ account_kind: 'organization' }, { organization_bindings: [] },
    { account_id: ' A/003' }, { account_id: '🚩'.repeat(33) }]) {
    assert.throws(() => parseChatEntryBilling({ ...base, ...invalid }));
  }
});
