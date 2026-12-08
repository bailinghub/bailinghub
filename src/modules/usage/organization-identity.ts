import { createHmac, randomUUID } from 'node:crypto';
import type { PoolConnection, RowDataPacket } from 'mysql2/promise';
import type { UsageActor } from './contracts';
import type { UsageSessionContext } from './identity';
import { usageFields, usageKey, usageTokenHash } from './identity';
import { usageAssert } from './errors';
import { usageHash, type UsageRepository } from './repository';
import { integer } from './validation';

const SESSION_TTL_MS = 5 * 60_000;
interface ScopeIds { issuerId: string; accountId: string; serviceId: string }
export interface OrganizationScope extends ScopeIds {
  accountKind: string; accountState: string; accountRevision: number;
  issuerState: string; issuerRevision: number; issuerTokenHash: string;
  issuerPermissions: string[]; issuerServices: string[]; issuerAccounts: string[];
  enabled: boolean; grantRevision: number;
}
async function rows(conn: PoolConnection, sql: string, params: unknown[]) {
  return (await conn.query<RowDataPacket[]>(sql, params))[0];
}
function list(value: unknown): string[] {
  const parsed = typeof value === 'string' ? JSON.parse(value) : value;
  usageAssert(Array.isArray(parsed) && parsed.every(v => typeof v === 'string'), 'USAGE_UNAVAILABLE', '用量来源范围不可读。', 503);
  return parsed;
}

export async function organizationServiceReady(repository: UsageRepository): Promise<boolean> {
  const required: Record<string, string[]> = {
    bz_usage_organization_service_grants: ['issuer_id','account_id','service_id','enabled','revision','updated_at'],
    bz_usage_organization_sessions: ['id','issuer_id','account_id','service_id','principal_id','issuer_revision','account_revision','grant_revision','request_key','token_hash','state','expires_at','created_at'],
    bz_usage_billing_requests: ['actor_type','issuer_id'],
  };
  const [columns] = await repository.getPool().query<RowDataPacket[]>(
    'SELECT TABLE_NAME,COLUMN_NAME FROM information_schema.columns WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME IN (?)', [Object.keys(required)]);
  const present = new Set(columns.map(r => r.TABLE_NAME + '.' + r.COLUMN_NAME));
  return Object.entries(required).every(([t, fields]) => fields.every(f => present.has(t + '.' + f)));
}

/** One account -> issuer -> grant lock order for issuance, dispatch, revocation and administrator changes. */
export async function lockOrganizationScope(conn: PoolConnection, issuerId: string, accountId: string, serviceId: string,
  mode: 'read' | 'write' | 'enable_grant' = 'read'): Promise<OrganizationScope> {
  const lock = mode === 'read' ? 'FOR SHARE' : 'FOR UPDATE';
  const [account] = await rows(conn, 'SELECT kind,state,revision FROM bz_usage_accounts WHERE id=? FOR UPDATE', [accountId]);
  const [issuer] = await rows(conn, 'SELECT state,revision,token_hash,permissions_json,service_ids_json,account_ids_json FROM bz_usage_issuers WHERE id=? ' + lock, [issuerId]);
  usageAssert(issuer && issuer.state !== 'deleted' && account && account.state !== 'deleted',
    'USAGE_ACCOUNT_FORBIDDEN', '组织账户或身份来源不可用。', 403);
  if (mode === 'enable_grant') {
    // Exchange-only service identifiers may predate the model catalog. A catalog tombstone
    // cannot be repurposed, and concurrent catalog deletion shares this service lock.
    const [model] = await rows(conn, 'SELECT state FROM bz_usage_services WHERE id=? FOR SHARE', [serviceId]);
    usageAssert(model?.state !== 'deleted', 'USAGE_SERVICE_NOT_FOUND', '服务标识已删除。', 404);
  }
  const [grant] = await rows(conn, 'SELECT enabled,revision FROM bz_usage_organization_service_grants WHERE issuer_id=? AND account_id=? AND service_id=? ' + lock,
    [issuerId, accountId, serviceId]);
  return { issuerId, accountId, serviceId, accountKind: account.kind, accountState: account.state, accountRevision: Number(account.revision),
    issuerState: issuer.state, issuerRevision: Number(issuer.revision), issuerTokenHash: issuer.token_hash,
    issuerPermissions: list(issuer.permissions_json), issuerServices: list(issuer.service_ids_json), issuerAccounts: list(issuer.account_ids_json),
    enabled: !!grant?.enabled, grantRevision: Number(grant?.revision ?? 0) };
}

function assertSource(scope: OrganizationScope, requireExchange = true): void {
  usageAssert(scope.accountKind === 'organization', 'USAGE_ACCOUNT_FORBIDDEN', '组织服务需要既有组织账户。', 403);
  usageAssert(scope.accountState === 'active' && scope.issuerState === 'active', 'USAGE_ACCOUNT_SUSPENDED', '组织账户或用量来源已停用。', 403);
  usageAssert((!requireExchange || scope.issuerPermissions.includes('organization:exchange')) && scope.issuerServices.includes(scope.serviceId)
    && scope.issuerAccounts.includes(scope.accountId), 'USAGE_ACCOUNT_FORBIDDEN', '来源未获准使用此组织账户和换票服务。', 403);
}

export function assertOrganizationScope(scope: OrganizationScope, requireExchange = true): void {
  assertSource(scope, requireExchange);
  usageAssert(scope.enabled, 'USAGE_ACCOUNT_FORBIDDEN', '此来源尚未获准为该组织使用模型。', 403);
}

export function organizationPrincipalId(issuerId: string, accountId: string): string {
  return usageHash(['organization_service', issuerId, accountId]);
}

export function organizationActor(input: ScopeIds & { sessionId: string; expiresAt: number }): UsageSessionContext {
  const principalId = organizationPrincipalId(input.issuerId, input.accountId);
  return { ...input, actorType: 'organization_service', principalId, userId: principalId, modelAccess: 'token_gateway' };
}

function grantView(s: OrganizationScope) {
  return { issuer_id: s.issuerId, account_id: s.accountId, service_id: s.serviceId, enabled: s.enabled, revision: s.grantRevision };
}

export async function readOrganizationGrant(repository: UsageRepository, issuer: string, account: string, service: string) {
  return repository.withTransaction(async c => grantView(await lockOrganizationScope(c, issuer, account, service)));
}

export async function setOrganizationGrant(repository: UsageRepository, issuer: string, account: string, service: string, input: unknown, administrator: string) {
  const fields = ['request_key','expected_revision','enabled'];
  const body = usageFields(input, fields, fields);
  const requestKey = usageKey(body.request_key, 'request_key'), expectedRevision = integer(body.expected_revision, 'expected_revision');
  usageAssert(typeof body.enabled === 'boolean', 'USAGE_INVALID_INPUT', 'enabled 需要布尔值。', 400);
  const enabled = body.enabled;
  const key = usageHash(['organization-service-grant', issuer, account, service, requestKey]);
  const hash = usageHash([administrator, expectedRevision, enabled]);
  return repository.withTransaction(async c => {
    const scope = await lockOrganizationScope(c, issuer, account, service, enabled ? 'enable_grant' : 'write');
    const [receipt] = await rows(c, 'SELECT request_hash,result_json FROM bz_usage_billing_policy_changes WHERE change_key=? FOR SHARE', [key]);
    if (receipt) {
      usageAssert(receipt.request_hash === hash, 'USAGE_IDEMPOTENCY_CONFLICT', '请求键已用于不同的组织服务授权变更。');
      return typeof receipt.result_json === 'string' ? JSON.parse(receipt.result_json) : receipt.result_json;
    }
    usageAssert(scope.accountKind === 'organization', 'USAGE_ACCOUNT_FORBIDDEN', '仅组织账户可配置组织服务授权。', 403);
    if (enabled) assertSource(scope, false);
    usageAssert(scope.grantRevision === expectedRevision, 'USAGE_REVISION_CONFLICT', '授权配置已更新，请重新读取。');
    const previous = grantView(scope), result = { ...previous, enabled, revision: expectedRevision + 1 }, now = Date.now();
    await c.query(`INSERT INTO bz_usage_organization_service_grants(issuer_id,account_id,service_id,enabled,revision,updated_at) VALUES(?,?,?,?,?,?)
      ON DUPLICATE KEY UPDATE enabled=VALUES(enabled), revision=VALUES(revision), updated_at=VALUES(updated_at)`,
      [issuer, account, service, enabled, result.revision, now]);
    await c.query('INSERT INTO bz_usage_billing_policy_changes(change_key,request_hash,issuer_id,account_id,administrator,request_key,previous_json,result_json,created_at) VALUES(?,?,?,?,?,?,?,?,?)',
      [key, hash, issuer, account, administrator, requestKey, JSON.stringify(previous), JSON.stringify(result), now]);
    return result;
  });
}

function credential(issuerToken: string, sessionId: string): string {
  return 'bhu_o_' + createHmac('sha256', issuerToken).update('bailing.organization-session.v1:' + sessionId).digest('base64url');
}
function view(row: RowDataPacket): UsageSessionContext {
  return organizationActor({ sessionId: row.id, accountId: row.account_id, issuerId: row.issuer_id, serviceId: row.service_id, expiresAt: Number(row.expires_at) });
}
function validateSession(scope: OrganizationScope, row: RowDataPacket, actor: UsageActor) {
  assertOrganizationScope(scope);
  usageAssert(actor.actorType === 'organization_service' && actor.modelAccess === 'token_gateway' && actor.principalId === row.principal_id
    && actor.userId === row.principal_id && row.principal_id === organizationPrincipalId(scope.issuerId, scope.accountId)
    && row.issuer_id === actor.issuerId && row.account_id === actor.accountId && row.service_id === actor.serviceId && row.id === actor.sessionId,
    'USAGE_ACCOUNT_FORBIDDEN', '组织模型会话归属不匹配。', 403);
  usageAssert(row.state === 'active' && Number(row.expires_at) > Date.now() && Number(row.issuer_revision) === scope.issuerRevision
    && Number(row.account_revision) === scope.accountRevision && Number(row.grant_revision) === scope.grantRevision,
    'USAGE_IDENTITY_EXPIRED', '组织模型会话已过期或撤销，请使用新的请求键重新获取。', 401);
}

export async function exchangeOrganizationSession(repository: UsageRepository, issuerId: string, token: string, value: unknown) {
  const fields = ['request_key','account_id','service_id'];
  const body = usageFields(value, fields, fields), requestKey = usageKey(body.request_key, 'request_key');
  const account = usageKey(body.account_id, 'account_id', 64), service = usageKey(body.service_id, 'service_id');
  return repository.withTransaction(async c => {
    const scope = await lockOrganizationScope(c, issuerId, account, service, 'write');
    usageAssert(scope.issuerTokenHash === usageTokenHash(token), 'USAGE_ISSUER_REQUIRED', '来源凭据已轮换。', 401);
    assertOrganizationScope(scope);
    const [prior] = await rows(c, 'SELECT * FROM bz_usage_organization_sessions WHERE issuer_id=? AND request_key=? FOR UPDATE', [issuerId, requestKey]);
    let actor: UsageSessionContext;
    if (prior) {
      usageAssert(prior.account_id === account && prior.service_id === service, 'USAGE_IDEMPOTENCY_CONFLICT', '原换票请求对应不同组织或服务。');
      actor = view(prior);
      validateSession(scope, prior, actor);
    } else {
      const now = Date.now();
      actor = organizationActor({ sessionId: randomUUID(), accountId: account, issuerId, serviceId: service, expiresAt: now + SESSION_TTL_MS });
      await c.query(`INSERT INTO bz_usage_organization_sessions(id,issuer_id,account_id,service_id,principal_id,issuer_revision,account_revision,grant_revision,request_key,token_hash,state,expires_at,created_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,'active',?,?)`, [actor.sessionId, issuerId, account, service, actor.principalId, scope.issuerRevision,
        scope.accountRevision, scope.grantRevision, requestKey, usageTokenHash(credential(token, actor.sessionId)), actor.expiresAt, now]);
    }
    return { schema: 'bailing.organization-session.v1' as const, credential: credential(token, actor.sessionId), session: { ...actor, userId: null } };
  });
}

export async function validateOrganizationActor(c: PoolConnection, actor: UsageActor): Promise<void> {
  usageAssert(actor.issuerId && actor.serviceId, 'USAGE_ACCOUNT_FORBIDDEN', '组织服务主体缺少来源或服务。', 403);
  const scope = await lockOrganizationScope(c, actor.issuerId, actor.accountId, actor.serviceId);
  const [row] = await rows(c, 'SELECT * FROM bz_usage_organization_sessions WHERE id=? FOR SHARE', [actor.sessionId]);
  usageAssert(row, 'USAGE_IDENTITY_REQUIRED', '组织模型凭据无效。', 401);
  validateSession(scope, row, actor);
}

export async function authenticateOrganizationModel(repository: UsageRepository, token: string): Promise<UsageSessionContext> {
  usageAssert(/^bhu_o_[A-Za-z0-9_-]{43}$/.test(token), 'USAGE_IDENTITY_REQUIRED', '组织模型凭据无效。', 401);
  return repository.withTransaction(async c => {
    const [row] = await rows(c, 'SELECT * FROM bz_usage_organization_sessions WHERE token_hash=?', [usageTokenHash(token)]);
    usageAssert(row, 'USAGE_IDENTITY_REQUIRED', '组织模型凭据无效。', 401);
    const actor = view(row);
    await validateOrganizationActor(c, actor);
    return actor;
  });
}

export async function revokeOrganizationSession(repository: UsageRepository, issuerId: string, token: string, value: unknown): Promise<void> {
  const fields = ['session_id','account_id','service_id'], body = usageFields(value, fields, fields);
  const id = usageKey(body.session_id, 'session_id', 64), account = usageKey(body.account_id, 'account_id', 64), service = usageKey(body.service_id, 'service_id');
  await repository.withTransaction(async c => {
    const scope = await lockOrganizationScope(c, issuerId, account, service, 'write');
    usageAssert(scope.issuerTokenHash === usageTokenHash(token) && scope.issuerState === 'active'
      && scope.issuerPermissions.includes('organization:exchange'), 'USAGE_ISSUER_REQUIRED', '组织来源凭据无效。', 401);
    const [row] = await rows(c, 'SELECT issuer_id,account_id,service_id FROM bz_usage_organization_sessions WHERE id=? FOR UPDATE', [id]);
    usageAssert(row?.issuer_id === issuerId && row.account_id === account && row.service_id === service, 'USAGE_SESSION_NOT_FOUND', '未找到属于此来源、组织和服务的会话。', 404);
    await c.query("UPDATE bz_usage_organization_sessions SET state='revoked' WHERE id=?", [id]);
  });
}
