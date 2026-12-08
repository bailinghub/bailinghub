import { randomBytes, randomUUID } from 'node:crypto';
import type { PoolConnection, RowDataPacket } from 'mysql2/promise';
import type { UsageActor } from './contracts';
import { usageAssert } from './errors';
import { usageFields, usageKey, usageTokenHash, type UsageIdentity } from './identity';
import { assertOrganizationScope, lockOrganizationScope, organizationActor, type OrganizationScope } from './organization-identity';
import { usageHash } from './repository';

interface KeyRow extends RowDataPacket {
  issuer_id: string; account_id: string; service_id: string; key_id: string; token_hash: string | null;
  revision: number; issuer_revision: number; account_revision: number; grant_revision: number;
  expires_at: number | null;
}

function matchesAuthority(row: KeyRow, scope: OrganizationScope): boolean {
  return Number(row.issuer_revision) === scope.issuerRevision && Number(row.account_revision) === scope.accountRevision
    && Number(row.grant_revision) === scope.grantRevision;
}

function keyView(row?: KeyRow) {
  return { key_id: row?.key_id ?? null, revision: Number(row?.revision ?? 0),
    state: !row ? 'absent' : !row.token_hash ? 'revoked' : row.expires_at !== null && Number(row.expires_at) <= Date.now() ? 'expired' : 'issued',
    expires_at: row?.expires_at == null ? null : Number(row.expires_at) };
}
const keyTable = 'bz_usage_organization_model_keys';
export async function organizationKeysReady(identity: UsageIdentity) {
  try {
    await identity.repository.getPool().query(`SELECT issuer_id,account_id,service_id,key_id,token_hash,revision,issuer_revision,account_revision,grant_revision,expires_at,updated_at FROM ${keyTable} LIMIT 0`);
    return true;
  } catch (err) {
    if (['ER_NO_SUCH_TABLE','ER_BAD_FIELD_ERROR'].includes(String((err as {code?: string}).code))) return false;
    throw err;
  }
}

export async function readOrganizationModelKey(identity: UsageIdentity, issuer: string, account: string, service: string) {
  return identity.repository.withTransaction(async conn => {
    const scope = await lockOrganizationScope(conn, issuer, account, service);
    const [rows] = await conn.query<KeyRow[]>(
      `SELECT * FROM ${keyTable} WHERE issuer_id=? AND account_id=? AND service_id=? FOR SHARE`, [issuer, account, service]);
    const row = rows[0], key = keyView(row);
    if (row && key.state === 'issued' && (!scope.enabled || !matchesAuthority(row, scope))) key.state = 'invalidated';
    return key;
  });
}

export async function changeOrganizationModelKey(identity: UsageIdentity, issuer: string, account: string, service: string, administrator: string, raw: unknown) {
  const b = usageFields(raw, ['action','request_key','expected_revision','expires_at'], ['action','request_key','expected_revision']);
  usageAssert(typeof b.action === 'string' && ['issue', 'rotate', 'revoke'].includes(b.action) && Number.isSafeInteger(b.expected_revision) && Number(b.expected_revision) >= 0,
    'USAGE_INVALID_INPUT','请选择签发、轮换或撤销，并提供当前修订。',400);
  const expires = b.expires_at;
  usageAssert(expires === undefined || (b.action !== 'revoke' && Number.isSafeInteger(expires) && Number(expires) > 0),
    'USAGE_INVALID_INPUT','有效期应为 Unix 毫秒时间。',400);
  const change = usageHash(['organization-model-key',issuer,account,service,usageKey(b.request_key,'request_key')]);
  const hash = usageHash([administrator,b]);
  return identity.repository.withTransaction(async conn => {
    const scope = await lockOrganizationScope(conn, issuer, account, service, 'write');
    const [changes] = await conn.query<RowDataPacket[]>('SELECT request_hash,result_json FROM bz_usage_changes WHERE change_key=? FOR UPDATE',[change]);
    if (changes[0]) {
      usageAssert(changes[0].request_hash === hash, 'USAGE_IDEMPOTENCY_CONFLICT','原请求键已用于不同操作。');
      const saved = typeof changes[0].result_json === 'string' ? JSON.parse(changes[0].result_json) : changes[0].result_json;
      return { ...saved.key, credential: null, replayed: true };
    }
    const [rows] = await conn.query<KeyRow[]>(`SELECT * FROM ${keyTable} WHERE issuer_id=? AND account_id=? AND service_id=? FOR UPDATE`,[issuer,account,service]);
    const prev = rows[0], old = keyView(prev), now = Date.now(), revision = old.revision + 1;
    usageAssert(old.revision === b.expected_revision, 'USAGE_REVISION_CONFLICT','密钥状态已变化，请刷新。');
    let credential: string | null = null;
    if (b.action === 'revoke') {
      usageAssert(prev?.token_hash,'USAGE_NOT_FOUND','没有可撤销的组织模型密钥。',404);
      await conn.execute(`UPDATE ${keyTable} SET token_hash=NULL,revision=?,updated_at=? WHERE key_id=?`,[revision,now,prev.key_id]);
    } else {
      assertOrganizationScope(scope, false);
      usageAssert(b.action === 'issue' ? !prev?.token_hash : !!prev?.token_hash, 'USAGE_REVISION_CONFLICT','已有密钥请选择轮换，首次签发或撤销后请选择签发。');
      usageAssert(expires === undefined || Number(expires) > now,'USAGE_INVALID_INPUT','有效期须晚于当前时间。',400);
      const [grants] = await conn.query<RowDataPacket[]>(`SELECT g.state,g.starts_at,g.expires_at FROM bz_usage_billing_heads h
        JOIN bz_usage_billing_grants g ON g.id=h.grant_id WHERE h.account_id=? FOR SHARE`,[account]);
      const plan = grants[0];
      usageAssert(plan && plan.state === 'active' && Number(plan.starts_at) <= now,'SERVICE_NOT_ENTITLED','该组织需要已生效的套餐。',403);
      usageAssert(plan.expires_at === null || Number(plan.expires_at) > now,'SUBSCRIPTION_EXPIRED','组织套餐已到期。',403);
      credential = 'bhu_k_' + randomBytes(32).toString('base64url');
      // A fresh key_id makes any in-flight pre-dispatch authorization refer to the old key version.
      await conn.execute(`INSERT INTO ${keyTable} (issuer_id,account_id,service_id,key_id,token_hash,revision,issuer_revision,account_revision,grant_revision,expires_at,updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?) ON DUPLICATE KEY UPDATE key_id=VALUES(key_id),token_hash=VALUES(token_hash),revision=VALUES(revision),
        issuer_revision=VALUES(issuer_revision),account_revision=VALUES(account_revision),grant_revision=VALUES(grant_revision),expires_at=VALUES(expires_at),updated_at=VALUES(updated_at)`,
        [issuer,account,service,randomUUID(),usageTokenHash(credential),revision,scope.issuerRevision,scope.accountRevision,scope.grantRevision,expires === undefined ? null : Number(expires),now]);
    }
    const [saved] = await conn.query<KeyRow[]>(`SELECT * FROM ${keyTable} WHERE issuer_id=? AND account_id=? AND service_id=?`,[issuer,account,service]);
    const key = keyView(saved[0]);
    await conn.execute('INSERT INTO bz_usage_changes(change_key,request_hash,result_json,created_at) VALUES(?,?,?,?)',
      [change,hash,JSON.stringify({key,administrator,action:b.action,issuer_id:issuer,account_id:account,service_id:service}),now]);
    return { ...key, credential, replayed: false };
  });
}

function toActor(row: KeyRow) {
  return organizationActor({sessionId:'orgkey:' + row.key_id, issuerId:row.issuer_id,accountId:row.account_id,serviceId:row.service_id,
    expiresAt: row.expires_at === null ? Number.MAX_SAFE_INTEGER : Number(row.expires_at)});
}
export async function validateOrganizationModelKey(_identity: UsageIdentity, conn: PoolConnection, actor: UsageActor) {
  usageAssert(actor.actorType === 'organization_service' && actor.issuerId && actor.serviceId && actor.sessionId.startsWith('orgkey:'),
    'USAGE_ACCOUNT_FORBIDDEN','组织模型密钥与主体不符。',403);
  const scope = await lockOrganizationScope(conn,actor.issuerId,actor.accountId,actor.serviceId);
  assertOrganizationScope(scope, false);
  const [rows] = await conn.query<KeyRow[]>(`SELECT * FROM ${keyTable} WHERE key_id=? FOR SHARE`,[actor.sessionId.slice(7)]);
  const row = rows[0];
  usageAssert(row?.token_hash && (row.expires_at === null || Number(row.expires_at) > Date.now()),'USAGE_IDENTITY_EXPIRED','组织模型密钥已失效。',401);
  const expected = toActor(row);
  usageAssert(actor.accountId===expected.accountId && actor.issuerId===expected.issuerId && actor.serviceId===expected.serviceId
    && actor.principalId===expected.principalId && actor.userId===expected.userId && actor.modelAccess===expected.modelAccess,'USAGE_ACCOUNT_FORBIDDEN','密钥与原组织或服务不符。',403);
  usageAssert(matchesAuthority(row,scope),
    'USAGE_IDENTITY_EXPIRED','组织授权已变更，请重新签发或轮换密钥。',401);
}
export async function authenticateOrganizationModelKey(identity: UsageIdentity, token: string) {
  usageAssert(/^bhu_k_[A-Za-z0-9_-]{43}$/.test(token),'USAGE_IDENTITY_REQUIRED','需要有效的组织模型密钥。',401);
  const [rows] = await identity.repository.getPool().query<KeyRow[]>(`SELECT * FROM ${keyTable} WHERE token_hash=?`,[usageTokenHash(token)]);
  usageAssert(rows[0],'USAGE_IDENTITY_REQUIRED','组织模型密钥无效或已撤销。',401);
  const actor = toActor(rows[0]);
  await identity.repository.withTransaction(conn => validateOrganizationModelKey(identity,conn,actor));
  return actor;
}
