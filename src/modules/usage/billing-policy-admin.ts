import type { PoolConnection, RowDataPacket } from 'mysql2/promise';
import { usageAssert } from './errors';
import { USAGE_ISSUER_PERMISSIONS, usageFields, usageKey } from './identity';
import { usageHash, type UsageRepository } from './repository';
import { integer } from './validation';

function json<T>(value: unknown): T {
  return (typeof value === 'string' ? JSON.parse(value) : value) as T;
}
function list(value: unknown, field: string, max: number, keyLength: number): string[] {
  usageAssert(Array.isArray(value) && value.length <= max, 'USAGE_INVALID_INPUT', `请检查 ${field} 的范围。`, 400);
  const ids = value.map(id => usageKey(id, field, keyLength)).sort();
  usageAssert(new Set(ids).size === ids.length, 'USAGE_INVALID_INPUT', `${field} 有重复项。`, 400);
  return ids;
}
async function select(c: PoolConnection, sql: string, params: unknown[]) {
  return (await c.query<RowDataPacket[]>(sql, params))[0];
}
async function lockIssuer(c: PoolConnection, issuerId: string, lock: 'FOR UPDATE' | 'FOR SHARE' = 'FOR UPDATE') {
  const [issuer] = await select(c, `SELECT id,state,permissions_json,service_ids_json,account_ids_json,revision FROM bz_usage_issuers WHERE id=? ${lock}`, [issuerId]);
  usageAssert(issuer && issuer.state !== 'deleted', 'USAGE_NOT_FOUND', '身份来源不存在或已删除。', 404);
  return issuer;
}
async function policyView(c: PoolConnection, issuer: RowDataPacket) {
  const [p] = await select(c, 'SELECT revision,account_ids_json,plan_ids_json FROM bz_usage_issuer_billing_policies WHERE issuer_id=? FOR SHARE', [issuer.id]);
  return {
    issuer_id: String(issuer.id), revision: Number(p?.revision ?? 0), issuer_revision: Number(issuer.revision),
    permissions: json<string[]>(issuer.permissions_json), service_ids: json<string[]>(issuer.service_ids_json),
    // Before the first policy, the issuer uses its legacy account and catalog rules.
    account_ids: json<string[]>(p?.account_ids_json ?? issuer.account_ids_json),
    plan_ids: p ? json<string[]>(p.plan_ids_json) : null,
  };
}
async function delegationView(c: PoolConnection, issuerId: string, accountId: string) {
  const [d] = await select(c, 'SELECT revision,operations_json FROM bz_usage_billing_delegations WHERE issuer_id=? AND account_id=? FOR SHARE', [issuerId, accountId]);
  return { issuer_id: issuerId, account_id: accountId, revision: Number(d?.revision ?? 0), operations: d ? json<string[]>(d.operations_json) : [] };
}

// The caller holds the issuer lock. Each configuration change and its historical receipt
// commit together. Replaying the same request returns the original receipt after later edits.
async function change<T>(c: PoolConnection, issuerId: string, accountId: string | null, administrator: string,
  input: Record<string, unknown>, previous: { revision: number }, write: (revision: number, now: number) => Promise<T>) {
  const requestKey = usageKey(input.request_key, 'request_key');
  const key = usageHash(['billing-policy-admin', issuerId, accountId, requestKey]);
  const hash = usageHash([administrator, input]);
  const [receipt] = await select(c, 'SELECT request_hash,result_json FROM bz_usage_billing_policy_changes WHERE change_key=?', [key]);
  if (receipt) {
    usageAssert(receipt.request_hash === hash, 'USAGE_IDEMPOTENCY_CONFLICT', '原请求键关联了其他配置变更。');
    return json<T>(receipt.result_json);
  }
  usageAssert(integer(input.expected_revision, 'expected_revision') === previous.revision, 'USAGE_REVISION_CONFLICT', '配置已更新，请重新读取。');
  const now = Date.now();
  const result = await write(previous.revision + 1, now);
  await c.query('INSERT INTO bz_usage_billing_policy_changes(change_key,request_hash,issuer_id,account_id,administrator,request_key,previous_json,result_json,created_at) VALUES(?,?,?,?,?,?,?,?,?)',
    [key, hash, issuerId, accountId, administrator, requestKey, JSON.stringify(previous), JSON.stringify(result), now]);
  return result;
}

export async function readBillingPolicy(repository: UsageRepository, issuerId: string, accountId?: string) {
  return repository.withTransaction(async c => {
    const issuer = await lockIssuer(c, issuerId, 'FOR SHARE');
    return accountId === undefined ? policyView(c, issuer) : delegationView(c, issuerId, accountId);
  });
}

export function setBillingPolicy(repository: UsageRepository, issuerId: string, value: unknown, administrator: string) {
  const fields = ['request_key', 'expected_revision', 'permissions', 'service_ids', 'account_ids', 'plan_ids'];
  const input = usageFields(value, [...fields, 'expected_issuer_revision'], fields);
  const expectedIssuer = input.expected_issuer_revision === undefined ? undefined : integer(input.expected_issuer_revision, 'expected_issuer_revision', 1);
  const permissions = list(input.permissions, 'permissions', USAGE_ISSUER_PERMISSIONS.length, 64);
  usageAssert(permissions.every(p => (USAGE_ISSUER_PERMISSIONS as readonly string[]).includes(p)), 'USAGE_INVALID_INPUT', '存在未知来源权限。', 400);
  const serviceIds = list(input.service_ids, 'service_ids', 64, 128);
  const accountIds = list(input.account_ids, 'account_ids', 256, 64);
  const planIds = list(input.plan_ids, 'plan_ids', 256, 191);
  return repository.withTransaction(async c => {
    // The billing and identity writers lock accounts before the issuer. Sorted primary
    // keys also give overlapping, independently managed scopes the same lock order.
    const accounts = accountIds.length ? await select(c, 'SELECT id,state,kind FROM bz_usage_accounts WHERE id IN (?) ORDER BY id FOR SHARE', [accountIds]) : [];
    const issuer = await lockIssuer(c, issuerId);
    const previous = await policyView(c, issuer);
    return change(c, issuerId, null, administrator, input, previous, async (revision, now) => {
      usageAssert(expectedIssuer === undefined || expectedIssuer === previous.issuer_revision,
        'USAGE_REVISION_CONFLICT', '来源已更新，请重新读取授权。');
      usageAssert(accounts.length === accountIds.length && accounts.every(a => a.state === 'active' && a.kind !== null),
        'USAGE_ACCOUNT_FORBIDDEN', '只能配置已存在且启用的账户。', 403);
      if (planIds.length) {
        const plans = await select(c, 'SELECT id FROM bz_usage_billing_plans WHERE id IN (?) AND state<>? ORDER BY id FOR SHARE', [planIds, 'deleted']);
        usageAssert(plans.length === planIds.length, 'USAGE_NOT_FOUND', '来源范围包含不存在的套餐。', 404);
      }
      // Existing exchange-only service IDs may predate the billing-model catalog.
      const additions = serviceIds.filter(id => !previous.service_ids.includes(id));
      if (additions.length) {
        const services = await select(c, 'SELECT id FROM bz_usage_services WHERE id IN (?) AND state<>? ORDER BY id FOR SHARE', [additions, 'deleted']);
        usageAssert(services.length === additions.length, 'USAGE_SERVICE_NOT_FOUND', '来源范围包含不存在的服务。', 404);
      }
      const narrowed = previous.permissions.some(p => !permissions.includes(p))
        || previous.service_ids.some(id => !serviceIds.includes(id))
        || json<string[]>(issuer.account_ids_json).some(id => !accountIds.includes(id));
      const issuerRevision = Number(issuer.revision) + (narrowed ? 1 : 0);
      await c.query('UPDATE bz_usage_issuers SET permissions_json=?,service_ids_json=?,account_ids_json=?,revision=?,updated_at=? WHERE id=?',
        [JSON.stringify(permissions), JSON.stringify(serviceIds), JSON.stringify(accountIds), issuerRevision, now, issuerId]);
      await c.query(`INSERT INTO bz_usage_issuer_billing_policies(issuer_id,revision,account_ids_json,plan_ids_json,updated_at) VALUES(?,?,?,?,?)
        ON DUPLICATE KEY UPDATE revision=VALUES(revision),account_ids_json=VALUES(account_ids_json),plan_ids_json=VALUES(plan_ids_json),updated_at=VALUES(updated_at)`,
        [issuerId, revision, JSON.stringify(accountIds), JSON.stringify(planIds), now]);
      return { issuer_id: issuerId, revision, issuer_revision: issuerRevision, permissions, service_ids: serviceIds, account_ids: accountIds, plan_ids: planIds };
    });
  });
}

export function setBillingDelegation(repository: UsageRepository, issuerId: string, accountId: string, value: unknown, administrator: string) {
  const fields = ['request_key', 'expected_revision', 'operations'];
  const input = usageFields(value, fields, fields);
  const operations = list(input.operations, 'operations', 2, 16);
  usageAssert(operations.every(op => op === 'reset' || op === 'replace'), 'USAGE_INVALID_INPUT', '仅支持按账户委托重置或更换。', 400);
  return repository.withTransaction(async c => {
    const [account] = await select(c, 'SELECT state FROM bz_usage_accounts WHERE id=? FOR UPDATE', [accountId]);
    const issuer = await lockIssuer(c, issuerId);
    const policy = await policyView(c, issuer);
    const previous = await delegationView(c, issuerId, accountId);
    return change(c, issuerId, accountId, administrator, input, previous, async (revision, now) => {
      if (operations.length) {
        usageAssert(account?.state === 'active' && policy.revision > 0 && policy.account_ids.includes(accountId),
          'USAGE_ACCOUNT_FORBIDDEN', '请先把启用账户加入来源的套餐管理范围。', 403);
        const [grant] = await select(c, `SELECT g.source_owner FROM bz_usage_billing_heads h JOIN bz_usage_billing_grants g ON g.id=h.grant_id
          WHERE h.account_id=? FOR SHARE`, [accountId]);
        usageAssert(grant?.source_owner === 'hub', 'USAGE_SOURCE_CONFLICT', '仅可委托中枢原发放的当前套餐。', 403);
      } else {
        usageAssert(previous.revision > 0, 'USAGE_NOT_FOUND', '没有可撤销的账户委托。', 404);
      }
      await c.query(`INSERT INTO bz_usage_billing_delegations(issuer_id,account_id,revision,operations_json,updated_at) VALUES(?,?,?,?,?)
        ON DUPLICATE KEY UPDATE revision=VALUES(revision),operations_json=VALUES(operations_json),updated_at=VALUES(updated_at)`,
        [issuerId, accountId, revision, JSON.stringify(operations), now]);
      return { issuer_id: issuerId, account_id: accountId, revision, operations };
    });
  });
}
