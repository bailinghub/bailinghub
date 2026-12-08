import type { PoolConnection, RowDataPacket } from 'mysql2/promise';
import { billingPeriod } from './billing-ledger';
import type { BillingGrant, BillingManagement, BillingPlan, BillingSummary } from './billing-contracts';
import { UsageError, usageAssert } from './errors';

type IssuerRow = RowDataPacket & {
  id: string; state: string; revision: number; permissions_json: unknown; service_ids_json: unknown; account_ids_json: unknown;
};
type Account = { id: string; kind: string; state: string };
export type BillingIssuer = { id: string; revision?: number };
export type BillingOperation = 'grant' | 'replace' | 'reset' | 'control';
export interface BillingAuthority {
  source: string; permissions: string[]; serviceIds: string[];
  writable: boolean; planIds: string[] | null; delegated: string[];
}

function ids(value: unknown): string[] {
  const list = typeof value === 'string' ? JSON.parse(value) : value;
  usageAssert(Array.isArray(list) && list.every(x => typeof x === 'string'), 'USAGE_UNAVAILABLE', '套餐授权配置无效。', 503);
  return list;
}

/** The account (if any) is already locked. Policy administrators serialize changes on the same issuer row. */
export async function billingAuthority(c: PoolConnection, credential: BillingIssuer, account?: Account): Promise<BillingAuthority> {
  const [[issuer]] = await c.query<IssuerRow[]>('SELECT id,state,revision,permissions_json,service_ids_json,account_ids_json FROM bz_usage_issuers WHERE id=? FOR SHARE', [credential.id]);
  usageAssert(issuer?.state === 'active' && (credential.revision === undefined || Number(issuer.revision) === credential.revision),
    'USAGE_ISSUER_REQUIRED', '身份来源已停用或更新，请重新认证。', 401);
  const [[policy]] = await c.query<RowDataPacket[]>('SELECT plan_ids_json,account_ids_json FROM bz_usage_issuer_billing_policies WHERE issuer_id=? FOR SHARE', [issuer.id]);
  const result: BillingAuthority = {
    source: 'issuer:' + issuer.id, permissions: ids(issuer.permissions_json), serviceIds: ids(issuer.service_ids_json),
    writable: false, planIds: policy ? ids(policy.plan_ids_json) : null, delegated: [],
  };
  if (!account) return result;
  usageAssert(account.state !== 'archived' && account.state !== 'deleted', 'USAGE_ACCOUNT_FORBIDDEN', '此来源无权访问该账户。', 403);
  if (!ids(issuer.account_ids_json).includes(account.id)) {
    const [members] = account.kind === 'personal' ? await c.query<RowDataPacket[]>(
      "SELECT 1 FROM bz_usage_members m JOIN bz_usage_users u ON u.id=m.user_id WHERE m.account_id=? AND u.issuer_id=? AND m.state='active' LIMIT 1 FOR SHARE", [account.id, issuer.id]) : [[]];
    usageAssert(members.length > 0, 'USAGE_ACCOUNT_FORBIDDEN', '此来源无权访问该账户。', 403);
  }
  result.writable = !policy || ids(policy.account_ids_json).includes(account.id);
  if (policy && result.writable) {
    const [[delegation]] = await c.query<RowDataPacket[]>('SELECT operations_json FROM bz_usage_billing_delegations WHERE issuer_id=? AND account_id=? FOR SHARE', [issuer.id, account.id]);
    if (delegation) result.delegated = ids(delegation.operations_json);
  }
  return result;
}

export function planScopeReason(authority: BillingAuthority, template: BillingPlan): string | null {
  if (authority.planIds !== null && !authority.planIds.includes(template.id)) return 'USAGE_PLAN_NOT_ALLOWED';
  return coversServices(authority, template.config.serviceIds) ? null : 'USAGE_FORBIDDEN';
}
function coversServices(authority: BillingAuthority, serviceIds: string[]): boolean {
  return serviceIds.every(id => authority.serviceIds.includes(id));
}
export function scopeReason(authority: BillingAuthority, op: BillingOperation): string | null {
  if (!authority.writable) return 'USAGE_ACCOUNT_FORBIDDEN';
  if (!authority.permissions.includes('entitlements:write') || (op !== 'control' && !authority.permissions.includes('allowance:grant'))) return 'USAGE_FORBIDDEN';
  return null;
}
export function ownerReason(authority: BillingAuthority, owner: string, op: BillingOperation): string | null {
  if (owner === authority.source) return null;
  if (owner === 'hub' && authority.planIds !== null && (op === 'replace' || op === 'reset')) {
    return authority.delegated.includes(op) ? null : 'USAGE_DELEGATION_REQUIRED';
  }
  return 'USAGE_SOURCE_CONFLICT';
}
export function resetReason(authority: BillingAuthority, current: BillingGrant | null, template: BillingSummary['plan'], now: number): string | null {
  if (!current) return 'SERVICE_NOT_ENTITLED';
  const owner = ownerReason(authority, current.sourceOwner, 'reset');
  if (owner) return owner;
  if (!template || current.state !== 'active' || !billingPeriod(current, now)) return 'SERVICE_NOT_ENTITLED';
  return coversServices(authority, template.serviceIds) ? null : 'USAGE_FORBIDDEN';
}

export function managementActions(authority: BillingAuthority, state: string, current: BillingGrant | null, template: BillingSummary['plan'], now: number, plans: BillingPlan[]): BillingManagement {
  const blocked = state !== 'active' ? 'USAGE_ACCOUNT_SUSPENDED' : scopeReason(authority, 'grant');
  const ids = plans.filter(p => p.state === 'active' && !planScopeReason(authority, p)).map(p => p.id);
  const noTargets = ids.length === 0 ? 'USAGE_PLAN_NOT_ALLOWED' : null;
  const existing = current ? ownerReason(authority, current.sourceOwner, 'replace') : 'USAGE_NO_CURRENT_PLAN';
  const grant = blocked ?? (current ? 'USAGE_PLAN_ALREADY_GRANTED' : noTargets);
  const replace = blocked ?? existing ?? noTargets;
  const reset = blocked ?? resetReason(authority, current, template, now);
  return { actions: {
    grant: { allowed: !grant, reason: grant, plan_ids: grant ? [] : ids },
    replace: { allowed: !replace, reason: replace, plan_ids: replace ? [] : ids },
    reset: { allowed: !reset, reason: reset },
  } };
}

export function accountControlReason(authority: BillingAuthority, current: BillingGrant | null, template: BillingSummary['plan'], now: number, state: 'active' | 'suspended'): string | null {
  if (!current) return 'USAGE_NO_CURRENT_PLAN';
  if (current.sourceOwner !== authority.source) return 'USAGE_SOURCE_CONFLICT';
  if (state === current.state) return 'USAGE_PLAN_ALREADY_IN_STATE';
  if (state === 'suspended') return null;
  if (!template || !billingPeriod(current, now)) return 'SERVICE_NOT_ENTITLED';
  return coversServices(authority, template.serviceIds) ? null : 'USAGE_FORBIDDEN';
}

/** A downstream can always display its own grant, but each mutation has a separate authority. */
export function accountManagementActions(authority: BillingAuthority, state: string, current: BillingGrant | null, template: BillingSummary['plan'], now: number, plans: BillingPlan[]) {
  const blocked = (op: BillingOperation) => state !== 'active' ? 'USAGE_ACCOUNT_SUSPENDED'
    : authority.permissions.includes('accounts:' + op) ? null : 'USAGE_FORBIDDEN';
  const result = (reason: string | null) => ({ allowed: reason === null, reason });
  const ids = plans.filter(p => p.state === 'active').map(p => p.id);
  const noTarget = ids.length ? null : 'USAGE_PLAN_NOT_ALLOWED';
  const grant = blocked('grant') ?? (current ? 'USAGE_PLAN_ALREADY_GRANTED' : noTarget);
  const replace = blocked('replace') ?? (current ? ownerReason(authority, current.sourceOwner, 'replace') : 'USAGE_NO_CURRENT_PLAN') ?? noTarget;
  return { actions: {
    grant: { ...result(grant), plan_ids: grant ? [] : ids },
    replace: { ...result(replace), plan_ids: replace ? [] : ids },
    reset: result(blocked('reset') ?? resetReason(authority, current, template, now)),
    suspend: result(blocked('control') ?? accountControlReason(authority, current, template, now, 'suspended')),
    resume: result(blocked('control') ?? accountControlReason(authority, current, template, now, 'active')),
  } };
}

export function requireAllowed(reason: string | null): void {
  if (!reason) return;
  const messages: Record<string,string> = {
    USAGE_PLAN_ALREADY_IN_STATE: '账户套餐已经处于所选状态。', USAGE_NO_CURRENT_PLAN: '账户尚未开通套餐。',
    USAGE_FORBIDDEN: '来源缺少此操作所需的权限或模型服务授权。', USAGE_ACCOUNT_FORBIDDEN: '账户不在该来源的管理范围内。',
    USAGE_SOURCE_CONFLICT: '该账户套餐由其他来源维护。', USAGE_DELEGATION_REQUIRED: '中枢尚未向此来源委托该账户的此项操作。',
    SERVICE_NOT_ENTITLED: '当前套餐状态不支持此操作。', USAGE_PLAN_NOT_ALLOWED: '此来源未获准发放该套餐。',
  };
  throw new UsageError(reason, messages[reason] ?? '不可执行该套餐操作。', 403);
}

export async function auditBillingAction(c: PoolConnection, actor: BillingAuthority, operation: BillingOperation, key: string, previous: BillingGrant | null, next: BillingGrant, at: number): Promise<BillingGrant> {
  await c.execute(
    'INSERT INTO bz_usage_billing_action_audit (account_id,actor_source,source_owner,operation,request_key,previous_grant_id,grant_id,created_at) VALUES(?,?,?,?,?,?,?,?)',
    [next.accountId, actor.source, next.sourceOwner, operation, key, previous?.id ?? null, next.id, at]);
  return { ...next, actorSource: actor.source, operation };
}
